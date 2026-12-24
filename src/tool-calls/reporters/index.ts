import type { ToolReporter } from "../facts.js";
import { AgentReporter } from "./agent.js";
import { BashReporter } from "./bash.js";
import { EditReporter, NotebookEditReporter, WriteReporter } from "./file-edit.js";
import {
  AgentControlReporter,
  AskUserQuestionReporter,
  EnterPlanModeReporter,
  ExitPlanModeReporter,
  GenericReporter,
  PlanToolReporter,
  ReportFindingsReporter,
  ScheduleReporter,
  SkillReporter,
} from "./interaction.js";
import { MonitorReporter } from "./monitor.js";
import { ReadReporter } from "./read.js";
import { GlobReporter, GrepReporter } from "./search.js";
import { WebFetchReporter, WebSearchReporter } from "./web.js";

const bash = new BashReporter();
const reporters: Record<string, ToolReporter> = {
  Agent: new AgentReporter(),
  Task: new AgentReporter(),
  Bash: bash,
  PowerShell: bash,
  Monitor: new MonitorReporter(),
  Read: new ReadReporter(),
  Write: new WriteReporter(),
  Edit: new EditReporter(),
  NotebookEdit: new NotebookEditReporter(),
  Glob: new GlobReporter(),
  Grep: new GrepReporter(),
  WebFetch: new WebFetchReporter(),
  WebSearch: new WebSearchReporter(),
  TodoWrite: new PlanToolReporter("TodoWrite"),
  TaskCreate: new PlanToolReporter("TaskCreate"),
  TaskUpdate: new PlanToolReporter("TaskUpdate"),
  TaskList: new PlanToolReporter("TaskList"),
  TaskGet: new PlanToolReporter("TaskGet"),
  ReportFindings: new ReportFindingsReporter(),
  EnterPlanMode: new EnterPlanModeReporter(),
  ExitPlanMode: new ExitPlanModeReporter(),
  AskUserQuestion: new AskUserQuestionReporter(),
  Skill: new SkillReporter(),
  ScheduleWakeup: new ScheduleReporter("ScheduleWakeup"),
  CronCreate: new ScheduleReporter("CronCreate"),
  CronDelete: new ScheduleReporter("CronDelete"),
};

/** The tools that control a subagent or a background task. */
const AGENT_CONTROL_TOOLS = ["SendMessage", "TaskStop", "ListAgents"] as const;
for (const name of AGENT_CONTROL_TOOLS) {
  reporters[name] = new AgentControlReporter(name);
}

/** The reporter of a tool. MCP tools and unknown tools get the generic reporter. */
export function reporterFor(toolName: string): ToolReporter {
  return Object.hasOwn(reporters, toolName) ? reporters[toolName] : new GenericReporter(toolName);
}
