import type {
  AskUserQuestionInput,
  CronCreateInput,
  CronDeleteInput,
  ReportFindingsInput,
  ScheduleWakeupInput,
  TaskCreateInput,
  TaskUpdateInput,
  TodoWriteInput,
} from "@anthropic-ai/claude-agent-sdk/sdk-tools.js";
import type { ToolCallContent } from "@agentclientprotocol/sdk/unstable";
import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
  type Stats,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { exitPlanModeRawOutput } from "../../exit-plan.js";
import { markdownEscape, textContent, toAcpContentUpdate } from "../content.js";
import type {
  ToolReporter,
  ToolResultContext,
  ToolResultFacts,
  ToolUseContext,
  ToolUseFacts,
} from "../facts.js";

/**
 * ExitPlanMode: the plan is input that the user approves.
 *
 * Claude writes the plan to a file under `plansDirectory` while it drafts it.
 * The CLI adds the file text as `plan` and the file path as `planFilePath` to
 * the complete input. A `planFile` client gets the path and reads the plan
 * from the file. Without the file, it gets the plan text like other clients.
 */
export class ExitPlanModeReporter implements ToolReporter {
  toolUse(input: unknown, { capabilities }: ToolUseContext): ToolUseFacts {
    const plan = (input as { plan?: string } | undefined)?.plan;
    const planFilePath = capabilities.air.planFile
      ? existingPlanFile((input as { planFilePath?: unknown } | undefined)?.planFilePath)
      : undefined;
    return {
      title: "Approve Plan",
      kind: "switch_mode",
      ...(planFilePath ? { planFilePath } : plan ? { display: [textContent(plan)] } : {}),
    };
  }

  /** The approval text repeats the plan, which the input holds. */
  toolResult(context: ToolResultContext): ToolResultFacts {
    const planFilePath = resultPlanFile(context);
    return {
      title: "Exited Plan Mode",
      rawOutput: undefined,
      ...(planFilePath ? { planFilePath, planFileReleased: true } : {}),
    };
  }

  /**
   * The rejection reason has no display form. Claude fences it, so unfence it.
   * A client that is not AIR gets the error text as the result to show.
   */
  errorResult(context: ToolResultContext): ToolResultFacts | undefined {
    const { toolUse, result, capabilities } = context;
    if (!capabilities.air.client) return undefined;
    const planFilePath = resultPlanFile(context);
    return {
      rawOutput: exitPlanModeRawOutput(toolUse.name, result.content),
      ...(planFilePath ? { planFilePath } : {}),
    };
  }
}

/** EnterPlanMode switches the session to plan mode, so it has the `switch_mode` kind like ExitPlanMode. */
export class EnterPlanModeReporter implements ToolReporter {
  toolUse(): ToolUseFacts {
    return { title: "EnterPlanMode", kind: "switch_mode" };
  }
}

/** The plan file of a result: the path of the input, else the `filePath` of the structured result. */
function resultPlanFile({ toolUse, structured, capabilities }: ToolResultContext) {
  if (!capabilities.air.planFile) return undefined;
  return (
    existingPlanFile((toolUse.input as { planFilePath?: unknown } | undefined)?.planFilePath) ??
    existingPlanFile((structured as { filePath?: unknown } | undefined)?.filePath)
  );
}

/** The path when it is an absolute path of a regular file, else undefined. */
function existingPlanFile(value: unknown): string | undefined {
  if (typeof value !== "string" || !path.isAbsolute(value)) return undefined;
  try {
    return statSync(value).isFile() ? value : undefined;
  } catch {
    return undefined;
  }
}

/** AskUserQuestion: the questions are input that the user reads. */
export class AskUserQuestionReporter implements ToolReporter {
  /**
   * AIR gets a fixed title, because the question is input. Every other client
   * gets the question of a single question as the title, like upstream.
   */
  toolUse(input: unknown, { capabilities }: ToolUseContext): ToolUseFacts {
    const ask = input as Partial<AskUserQuestionInput> | undefined;
    const questions = Array.isArray(ask?.questions) ? ask.questions : [];
    const display = questions
      .filter((q) => typeof q?.question === "string")
      .map((q) => textContent(q.question));
    const single =
      !capabilities.air.client && questions.length === 1 && questions[0]?.question
        ? questions[0].question
        : undefined;
    return {
      title: single ?? "Asking for your input",
      kind: "other",
      ...(display.length > 0 ? { display } : {}),
    };
  }
}

/** Skill: the skill name is the label. The result is a confirmation. */
export class SkillReporter implements ToolReporter {
  toolUse(input: unknown): ToolUseFacts {
    const skill = (input as { skill?: string } | undefined)?.skill;
    return { title: skill ? `Load skill: ${skill}` : "Load skill", kind: "other" };
  }

  toolResult(): ToolResultFacts {
    return {};
  }
}

/**
 * TodoWrite and the Task* tools. The stream reports them as a plan. Only a
 * permission request surfaces them as a tool call.
 */
export class PlanToolReporter implements ToolReporter {
  constructor(private readonly toolName: string) {}

  toolUse(input: unknown): ToolUseFacts {
    switch (this.toolName) {
      case "TodoWrite": {
        const todos = (input as TodoWriteInput | undefined)?.todos;
        return {
          title: Array.isArray(todos)
            ? `Update TODOs: ${todos.map((todo: any) => todo.content).join(", ")}`
            : "Update TODOs",
          kind: "think",
        };
      }
      case "TaskCreate": {
        const subject = (input as TaskCreateInput | undefined)?.subject;
        return { title: subject ? `Create task: ${subject}` : "Create task", kind: "think" };
      }
      case "TaskUpdate": {
        const subject = (input as TaskUpdateInput | undefined)?.subject;
        return { title: subject ? `Update task: ${subject}` : "Update task", kind: "think" };
      }
      case "TaskList":
        return { title: "List tasks", kind: "think" };
      default:
        return { title: "Get task", kind: "think" };
    }
  }
}

/** ReportFindings: the findings are input that the user reads. */
export class ReportFindingsReporter implements ToolReporter {
  toolUse(input: unknown): ToolUseFacts {
    const findings = (input as ReportFindingsInput | undefined)?.findings ?? [];
    return {
      title:
        findings.length === 0
          ? "Report findings: none found"
          : `Report ${findings.length} finding${findings.length === 1 ? "" : "s"}`,
      kind: "think",
      ...(findings.length > 0 ? { display: reportFindingsDisplay(findings) } : {}),
    };
  }

  /**
   * The result is only an acknowledgement ("N findings reported."), which
   * would otherwise replace the findings list the tool use showed. The
   * completed call keeps the same list as its content instead.
   */
  toolResult({ toolUse }: ToolResultContext): ToolResultFacts {
    const findings = (toolUse.input as ReportFindingsInput | undefined)?.findings ?? [];
    return findings.length > 0 ? { content: reportFindingsDisplay(findings) } : {};
  }
}

/** The findings of a ReportFindings input, as the user reads them. */
function reportFindingsDisplay(findings: ReportFindingsInput["findings"]): ToolCallContent[] {
  return findings.map((finding) =>
    textContent(
      `**${finding.file}${finding.line ? `:${finding.line}` : ""}** — ${finding.summary}`,
    ),
  );
}

/** Every other tool, MCP tools too: the result text is the result to show. */
export class GenericReporter implements ToolReporter {
  constructor(private readonly toolName: string) {}

  toolUse(input: unknown): ToolUseFacts {
    if (this.toolName !== "Other") {
      const mcp = mcpToolName(this.toolName);
      return {
        title: mcp ? `${mcp.server}: ${mcp.tool}` : this.toolName || "Unknown Tool",
        kind: "other",
      };
    }
    let json;
    try {
      json = JSON.stringify(input, null, 2);
    } catch {
      json = typeof input === "string" ? input : "{}";
    }
    return {
      title: this.toolName,
      kind: "other",
      display: [textContent(`\`\`\`json\n${json}\`\`\``)],
    };
  }

  toolResult({ result }: ToolResultContext): ToolResultFacts {
    const update = toAcpContentUpdate(result.content, result.is_error === true);
    if (!mcpToolName(this.toolName) || result.is_error === true || !update.content) {
      return update;
    }
    return {
      content: update.content.map((item) => {
        if (item.type !== "content" || item.content.type !== "text") {
          return item;
        }
        const formatted = formatJsonCodeBlock(item.content.text);
        return formatted ? textContent(formatted) : item;
      }),
    };
  }
}

function formatJsonCodeBlock(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== "object") {
      return undefined;
    }
    return markdownEscape(JSON.stringify(parsed, null, 2), "json");
  } catch {
    return undefined;
  }
}

/**
 * Splits `mcp__<server>__<tool>` the way Claude Code does: the server is the
 * segment up to the next `__`, the tool is the whole rest. `server` is the
 * normalized name, not the config key.
 */
export function mcpToolName(name: string): { server: string; tool: string } | undefined {
  const prefix = "mcp__";
  if (!name.startsWith(prefix)) return undefined;
  const rest = name.slice(prefix.length);
  const separator = rest.indexOf("__");
  if (separator <= 0) return undefined;
  const tool = rest.slice(separator + 2);
  if (!tool) return undefined;
  return { server: rest.slice(0, separator), tool };
}

/**
 * A tool that schedules a prompt (ScheduleWakeup, CronCreate) or removes a
 * schedule (CronDelete). Its title says what the input asks for.
 */
export class ScheduleReporter extends GenericReporter {
  toolUse(input: unknown): ToolUseFacts {
    const facts = super.toolUse(input);
    const { delaySeconds, reason, stop, cron, prompt, id } = (input ?? {}) as Partial<
      ScheduleWakeupInput & CronCreateInput & CronDeleteInput
    >;
    if (stop) return { ...facts, title: "Stop the scheduled wakeups" };
    if (delaySeconds) return { ...facts, title: `Wake up in ${delaySeconds}s: ${reason}` };
    if (cron) return { ...facts, title: `Schedule "${cron}": ${prompt}` };
    return id ? { ...facts, title: `Delete schedule ${id}` } : facts;
  }
}

/**
 * An agent control tool (SendMessage, TaskStop, ListAgents; for AIR also
 * Monitor). AIR shows the result in its own frame and parses the JSON result
 * of SendMessage and TaskStop. So AIR gets the error text as plain text,
 * without a fence. A client that is not AIR gets the fenced error text.
 */
export class AgentControlReporter extends GenericReporter {
  errorResult({ result, capabilities }: ToolResultContext): ToolResultFacts | undefined {
    return capabilities.air.client ? toAcpContentUpdate(result.content, false) : undefined;
  }
}

/** Roots a skill's directory may sit under, relative to the directory the scope resolves to. */
const SKILL_CONTAINER_DIRS = [".claude/skills", ".agents/skills"] as const;

/** Bytes of a `SKILL.md` that are read. A frontmatter block is far shorter, and the body is of no interest. */
const MAX_FRONTMATTER_BYTES = 8192;

/** `SKILL.md` files whose declared name is remembered. The cap keeps a long-lived adapter from growing forever. */
const MAX_CACHED_SKILLS = 1024;

/** The head of [file], up to [MAX_FRONTMATTER_BYTES], cut back to its last complete line. */
function frontmatterHead(file: string): string | undefined {
  let descriptor: number;
  try {
    descriptor = openSync(file, "r");
  } catch {
    return undefined;
  }
  try {
    const buffer = Buffer.allocUnsafe(MAX_FRONTMATTER_BYTES);
    const read = readSync(descriptor, buffer, 0, MAX_FRONTMATTER_BYTES, 0);
    const head = buffer.toString("utf8", 0, read);
    if (read < MAX_FRONTMATTER_BYTES) {
      return head;
    }
    // The last line of a head that filled the buffer may be cut in half, and half a name is the wrong name.
    const lastBreak = head.lastIndexOf("\n");
    return lastBreak < 0 ? "" : head.slice(0, lastBreak);
  } catch {
    return undefined;
  } finally {
    closeSync(descriptor);
  }
}

/**
 * The value [raw] carries, with its quotes resolved and a trailing comment dropped.
 *
 * This is the plain-scalar and single-line-quoted part of YAML, which is all a `name:` ever is. An unterminated
 * quote keeps what it opened, as the frontmatter of a broken file is still worth a guess.
 */
function frontmatterScalar(raw: string): string {
  const quote = raw[0];
  if (quote !== '"' && quote !== "'") {
    // A `#` only starts a comment at the start of the value or after a space, so `a#b` is one scalar.
    const comment = raw.search(/(?:^|[ \t])#/);
    return (comment < 0 ? raw : raw.slice(0, comment)).trim();
  }
  let value = "";
  for (let index = 1; index < raw.length; index++) {
    const character = raw[index];
    if (character === quote) {
      if (quote === "'" && raw[index + 1] === "'") {
        value += "'";
        index++;
        continue;
      }
      return value;
    }
    if (quote === '"' && character === "\\" && index + 1 < raw.length) {
      value += raw[++index];
      continue;
    }
    value += character;
  }
  return value;
}

/**
 * The `name:` that the frontmatter of [skillMdPath] declares, `undefined` when it declares none,
 * or `null` when the file could not be read.
 *
 * Only the frontmatter block is parsed, so a `name:` further down the body is not a name.
 */
function declaredSkillName(skillMdPath: string): string | null | undefined {
  const head = frontmatterHead(skillMdPath);
  if (head === undefined) {
    return null;
  }
  const lines = head.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") {
    return undefined;
  }
  for (const line of lines.slice(1)) {
    const trimmed = line.trim();
    if (trimmed === "---" || trimmed === "...") {
      break;
    }
    // A key at column 0, so a `name:` nested under another key is not the skill's name. A value needs a space
    // after the colon, as `name:value` is a plain scalar in YAML rather than a mapping.
    const match = /^name[ \t]*:(?:[ \t]+(.*))?$/.exec(line);
    if (match) {
      return frontmatterScalar(match[1]?.trim() ?? "") || undefined;
    }
  }
  return undefined;
}

/** What one read of a `SKILL.md` found, and the state of the file it found it in. */
type ScannedSkill = { signature: string; declaredName: string | undefined };

const scannedSkills = new Map<string, ScannedSkill>();

/**
 * The declared name of a `SKILL.md` whose [stats] are already known, read at most once per state of the file.
 *
 * The signature carries the inode change time next to the modification time, because a write that restores the
 * old modification time — `git checkout`, `cp -p`, a filesystem whose times have a one-second resolution —
 * still moves the change time, and a name that silently stayed behind resolves to the wrong skill forever.
 */
function cachedDeclaredName(skillMdPath: string, stats: Stats): string | null | undefined {
  const signature = `${stats.mtimeMs}:${stats.ctimeMs}:${stats.size}:${stats.ino}:${stats.dev}`;
  const cached = scannedSkills.get(skillMdPath);
  if (cached?.signature === signature) {
    return cached.declaredName;
  }
  const declaredName = declaredSkillName(skillMdPath);
  // A transient read error can clear without changing the stat signature, so the next pass must retry it.
  if (declaredName === null) {
    return null;
  }
  if (scannedSkills.size >= MAX_CACHED_SKILLS) {
    scannedSkills.clear();
  }
  scannedSkills.set(skillMdPath, { signature, declaredName });
  return declaredName;
}

/**
 * The container scans of one resolution, so that a list of commands lists each container once.
 *
 * A list of slash commands is resolved in one synchronous pass, and nothing on disk changes within it. The cache
 * therefore lives exactly as long as that pass: every later pass sees the directories as they are. The
 * marketplaces listing rides the same cache, keyed by the marketplaces directory: a marketplaces directory is
 * never a container, so no container scan ever reads that entry.
 */
export type SkillScanCache = Map<string, Map<string, string>>;

/**
 * The `SKILL.md` paths of [containerDir], keyed by the name their frontmatter declares.
 *
 * `statSync` follows links, so a skill reached through a symlinked directory is scanned like any other. The
 * listing is sorted, so that two skills declaring one name resolve to the same file on every machine.
 */
function skillsByDeclaredName(containerDir: string, scans?: SkillScanCache): Map<string, string> {
  const scanned = scans?.get(containerDir);
  if (scanned) {
    return scanned;
  }
  const byName = new Map<string, string>();
  let entries: string[];
  try {
    entries = readdirSync(containerDir).sort();
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    const file = path.join(containerDir, entry, "SKILL.md");
    let stats: Stats;
    try {
      stats = statSync(file);
    } catch {
      continue;
    }
    const name = cachedDeclaredName(file, stats);
    if (typeof name === "string" && !byName.has(name)) {
      byName.set(name, file);
    }
  }
  scans?.set(containerDir, byName);
  return byName;
}

/** Whether [segment] would take a join outside the directory it is joined to. */
function escapesContainer(segment: string): boolean {
  return path.isAbsolute(segment) || segment.split(/[/\\]/).includes("..");
}

/**
 * The marketplaces installed under [base], listed once per pass.
 *
 * The listing is loop-invariant for one command list, so it rides the same
 * per-pass cache as the container scans instead of being listed once per
 * scoped command. A missing marketplaces directory caches as empty, like a
 * container scan that finds nothing.
 */
function installedMarketplaces(base: string, scans?: SkillScanCache): string[] {
  const marketplaces = path.join(base, ".claude/plugins/marketplaces");
  const cached = scans?.get(marketplaces);
  if (cached) {
    return [...cached.keys()];
  }
  let installed: string[];
  try {
    installed = readdirSync(marketplaces).sort();
  } catch {
    installed = [];
  }
  scans?.set(marketplaces, new Map(installed.map((name) => [name, path.join(marketplaces, name)])));
  return installed;
}

/**
 * Absolute path of a skill's `SKILL.md`, or `undefined` when none of the known layouts holds one.
 *
 * The `Skill` tool reports only the skill's name, so the file has to be located by probing the layouts skills
 * actually use: project- and user-level `.claude/skills` (plus this repo's `.agents/skills` source of truth), and
 * for a `<prefix>:<name>` spelling either a plugin or a directory-scoped skill (`<prefix>/.claude/skills/<name>`),
 * which share that spelling. Only a path that exists on disk is returned, so a wrong guess costs nothing and
 * clients never render a link to a missing file.
 *
 * Claude Code advertises a skill by the `name:` of its frontmatter, which can differ from the name of the
 * directory, or of the symlink, that holds the file. A directory that carries the name therefore counts only
 * while the file in it declares that name or declares none; otherwise the same containers are scanned, in the
 * same order, for the `SKILL.md` that does declare it.
 *
 * A scoped name is only ever looked up in scoped containers: an unscoped skill with the same trailing name
 * is a different skill, so `plugin:foo` never resolves to the unscoped `foo`.
 *
 * [scans] holds the container listings of one resolution pass. Pass the same cache for every command of one
 * list, and each container is listed once instead of once per command.
 */
export function resolveSkillPath(
  skillName: string,
  cwd?: string,
  scans?: SkillScanCache,
): string | undefined {
  if (!cwd) {
    return undefined;
  }
  const colon = skillName.indexOf(":");
  const scope = colon < 0 ? undefined : skillName.slice(0, colon);
  const name = colon < 0 ? skillName : skillName.slice(colon + 1);
  // The name comes from the agent, so a separator or a `..` in it must never reach the filesystem.
  if (
    !name ||
    /[/\\]/.test(name) ||
    name === ".." ||
    (scope !== undefined && escapesContainer(scope))
  ) {
    return undefined;
  }
  const containers: string[] = [];
  const addContainers = (base: string) => {
    for (const container of SKILL_CONTAINER_DIRS) {
      containers.push(path.join(base, container));
    }
  };
  // A `<prefix>:<name>` skill is either directory-scoped or a plugin's; both spellings look identical.
  const addScopedContainers = (base: string) => {
    if (scope === undefined) {
      return;
    }
    addContainers(path.join(base, scope));
    containers.push(path.join(base, ".claude/plugins", scope, "skills"));
    // An installed plugin lives under the marketplace it came from, which its `<prefix>` does not name.
    const marketplaces = path.join(base, ".claude/plugins/marketplaces");
    for (const marketplace of installedMarketplaces(base, scans)) {
      containers.push(path.join(marketplaces, marketplace, "plugins", scope, "skills"));
    }
  };
  addScopedContainers(cwd);
  addScopedContainers(os.homedir());
  // A scoped name only ever lives in a scoped container, so the unscoped containers below are not searched
  // for one: falling through would resolve `plugin:foo` to an unrelated unscoped `foo` skill.
  const scopedContainers = containers.length;
  addContainers(cwd);
  addContainers(os.homedir());
  const searchable = scope === undefined ? containers : containers.slice(0, scopedContainers);
  for (const container of searchable) {
    const candidate = path.join(container, name, "SKILL.md");
    let stats: Stats;
    try {
      stats = statSync(candidate);
    } catch {
      continue;
    }
    if (!stats.isFile()) {
      continue;
    }
    const declared = cachedDeclaredName(candidate, stats);
    if (declared === undefined || declared === name) {
      return candidate;
    }
  }
  // A prompt command of `.claude/commands` is no skill, so its name must not be matched against a skill that
  // declares it somewhere else. Only the directory probe above may answer for it, by the name it carries.
  if (
    scope === undefined &&
    [cwd, os.homedir()].some((base) =>
      existsSync(path.join(base, ".claude/commands", `${name}.md`)),
    )
  ) {
    return undefined;
  }
  for (const container of searchable) {
    const declared = skillsByDeclaredName(container, scans).get(name);
    if (declared) {
      return declared;
    }
  }
  return undefined;
}
