#!/usr/bin/env node
// Checks `_session/history_tail` of the built agent (`dist/`) on a private copy of one real session.
//
//   node scripts/history-tail-check.mjs --src <project dir> --session <id> --cwd <recorded cwd> [--agent <repo>]
//
// `--src` is a project directory of Claude Code data (it holds `<id>.jsonl` and `<id>/subagents/`).
// The script copies it with APFS clones into a new folder in /tmp. The project folder of the copy has
// the name of the recorded `cwd`, as Claude Code names it. HOME, TMPDIR and CLAUDE_CONFIG_DIR of the
// agent point into the copy. The client sends only `initialize` and `_session/history_tail`. The script
// prints counts, sizes and times, never content, and it deletes the copy at the end.
//
// It checks:
// - a paged whole read gives the same updates as a read with one big page;
// - for each cut of the copy, the cut read plus the tail after the growth equals the whole read, for
//   each session;
// - no Claude Code process runs during a tail, and no file of the copy changes;
// - `held` is set when a live process of the registry has the session, and absent without one.
// It exits with 1 when a check fails.
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const args = {};
for (let i = 2; i < process.argv.length; i += 2)
  args[process.argv[i].replace(/^--/, "")] = process.argv[i + 1];
for (const name of ["src", "session", "cwd"]) {
  if (!args[name]) throw new Error(`--${name} is required`);
}
const S = args.session;
const SRC = path.resolve(args.src);
const AGENT = path.resolve(
  args.agent ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."),
);
const TAIL = "_session/history_tail";
const ALLOWED = new Set(["initialize", TAIL]);
const BIG_PAGE = 1_000_000_000;

const WORK = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "history-tail-check-")));
fs.chmodSync(WORK, 0o700);
const config = path.join(WORK, "claude");
const project = path.join(config, "projects", args.cwd.replace(/[^a-zA-Z0-9]/g, "-"));
const registry = path.join(config, "sessions");
for (const real of [path.join(os.homedir(), ".claude")]) {
  if (fs.existsSync(real) && project.startsWith(fs.realpathSync(real))) {
    throw new Error("refusing: the copy resolves into the real Claude data");
  }
}
const rootFile = path.join(project, `${S}.jsonl`);
const srcRoot = path.join(SRC, `${S}.jsonl`);
const srcSub = path.join(SRC, S, "subagents");
const subFiles = fs.existsSync(srcSub)
  ? fs.readdirSync(srcSub).filter((n) => /^agent-.+\.jsonl$/.test(n))
  : [];
const biggestSub = subFiles
  .map((n) => [n, fs.statSync(path.join(srcSub, n)).size])
  .sort((a, b) => b[1] - a[1])[0]?.[0];

const rootLines = (() => {
  const lines = fs.readFileSync(srcRoot, "utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
})();

/** The line count of the root after the first record of the last group of parallel tool calls. */
function parallelCut() {
  let last;
  for (let i = 1; i < rootLines.length; i++) {
    const a = parse(rootLines[i - 1]),
      b = parse(rootLines[i]);
    const id = a?.message?.id;
    if (a?.type === "assistant" && b?.type === "assistant" && id && id === b.message?.id) {
      const tools = (r) =>
        Array.isArray(r.message?.content) && r.message.content.some((c) => c?.type === "tool_use");
      if (tools(a) && tools(b)) last = i;
    }
  }
  return last;
}
function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function writeCopy({ rootKeep, subDrop }) {
  fs.rmSync(config, { recursive: true, force: true });
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(registry, { recursive: true });
  if (fs.existsSync(path.join(SRC, S)))
    execFileSync("/bin/cp", ["-cR", path.join(SRC, S), path.join(project, S)]);
  if (rootKeep !== undefined)
    fs.writeFileSync(rootFile, rootLines.slice(0, rootKeep).join("\n") + "\n");
  else execFileSync("/bin/cp", ["-c", srcRoot, rootFile]);
  if (subDrop && biggestSub) {
    const file = path.join(project, S, "subagents", biggestSub);
    const lines = fs.readFileSync(file, "utf8").split("\n");
    if (lines.at(-1) === "") lines.pop();
    fs.writeFileSync(file, lines.slice(0, Math.max(1, lines.length - subDrop)).join("\n") + "\n");
  }
}
function grow() {
  fs.copyFileSync(srcRoot, rootFile);
  if (biggestSub)
    fs.copyFileSync(path.join(srcSub, biggestSub), path.join(project, S, "subagents", biggestSub));
}
function copyHash() {
  const hash = createHash("sha256");
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const st = fs.statSync(file);
      if (st.isDirectory()) walk(file);
      else
        hash
          .update(`${path.relative(project, file)}:${st.size}:${st.mtimeMs}:`)
          .update(fs.readFileSync(file));
    }
  };
  walk(project);
  return hash.digest("hex");
}

function clientCapabilities() {
  const air = [
    "sessionFailure",
    "recommendedValue",
    "nativeSubagentSessions",
    "asyncTasks",
    "asyncTaskSessions",
    "backgroundSubagents",
    "agentFileChangeReport",
    "planFile",
    "diffPatch",
    "rawInputRendering",
    "planContentDelta",
    "modelProviderGroups",
    "loadReplayEnd",
    "sessionIndex",
    "historyTail",
  ];
  return {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    _meta: {
      "user-colocated": true,
      terminal_output_delta: true,
      "terminal-auth": true,
      "mermaid-rendering": true,
      "media-rendering": true,
      parameterizedModelPicker: true,
      permission: { version: 1, features: ["request_presentation"] },
      jetbrains: { air: { version: 1, capabilities: air } },
      "subagent-transcript": true,
    },
  };
}

/** Runs `body` against a new agent process. A tail request reports the time of the client and of the agent. */
async function withAgent(body) {
  const home = path.join(WORK, "home"),
    tmp = path.join(WORK, "tmp"),
    cwd = path.join(WORK, "work");
  for (const d of [home, tmp, cwd]) fs.mkdirSync(d, { recursive: true });
  const child = spawn(process.execPath, [path.join(AGENT, "dist", "index.js")], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
      LANG: "en_US.UTF-8",
      HOME: home,
      TMPDIR: tmp,
      CLAUDE_CONFIG_DIR: config,
      ANTHROPIC_API_KEY: "offline-tail-check-no-key",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
  });
  const agentTimes = [];
  let err = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (text) => {
    err += text;
    let nl;
    while ((nl = err.indexOf("\n")) >= 0) {
      const line = err.slice(0, nl);
      err = err.slice(nl + 1);
      const match = /\[session\/history_tail\].*durationMs=(\d+)/.exec(line);
      if (match) agentTimes.push(Number(match[1]));
    }
  });
  // The chunks of the line in progress; joined only at its end, so a big message is copied once.
  const pending = new Map();
  let chunks = [],
    nextId = 1,
    notifications = 0;
  child.stdout.on("data", (chunk) => {
    let start = 0,
      nl;
    while ((nl = chunk.indexOf(0x0a, start)) >= 0) {
      chunks.push(chunk.subarray(start, nl));
      const line = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      chunks = [];
      start = nl + 1;
      if (!line.length) continue;
      const msg = parse(line.toString("utf8"));
      if (!msg) continue;
      if (msg.id !== undefined && msg.method === undefined)
        pending.get(msg.id)?.({ msg, bytes: line.length });
      else if (msg.method !== undefined && msg.id !== undefined) {
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: "offline client" },
          }) + "\n",
        );
      } else if (msg.method === "session/update") notifications++;
    }
    if (start < chunk.length) chunks.push(chunk.subarray(start));
  });
  const children = () => {
    try {
      return execFileSync("/usr/bin/pgrep", ["-P", String(child.pid)])
        .toString()
        .trim()
        .split("\n")
        .filter(Boolean).length;
    } catch {
      return 0;
    }
  };
  let maxChildrenDuringTail = 0;
  const send = (method, params) => {
    if (!ALLOWED.has(method)) throw new Error(`refusing to send ${method}`);
    const id = nextId++;
    const t0 = performance.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 600_000);
      pending.set(id, ({ msg, bytes }) => {
        pending.delete(id);
        clearTimeout(timer);
        resolve({ ...msg, ms: Math.round(performance.now() - t0), bytes });
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };
  const exited = new Promise((r) => child.on("exit", r));
  try {
    const init = await send("initialize", {
      protocolVersion: 1,
      clientCapabilities: clientCapabilities(),
      clientInfo: { name: "history-tail-check", version: "1" },
    });
    if (init.error) throw new Error(`initialize failed: ${init.error.code}`);
    // The agent runs one short `claude` process after `initialize`. Wait until it ends.
    for (let i = 0; i < 50 && children() > 0; i++) await new Promise((r) => setTimeout(r, 100));
    const tail = async (cursor, limit) => {
      const before = agentTimes.length;
      const sampler = setInterval(
        () => (maxChildrenDuringTail = Math.max(maxChildrenDuringTail, children())),
        100,
      );
      try {
        const r = await send(TAIL, {
          sessionId: S,
          cwd: args.cwd,
          ...(cursor ? { cursor } : {}),
          ...(limit ? { limit } : {}),
        });
        maxChildrenDuringTail = Math.max(maxChildrenDuringTail, children());
        // The agent logs the line before it answers.
        await new Promise((r) => setImmediate(r));
        const agentMs = agentTimes.slice(before).at(-1);
        if (r.error) return { error: r.error.code, ms: r.ms, agentMs };
        return { ...r.result, ms: r.ms, agentMs, bytes: r.bytes };
      } finally {
        clearInterval(sampler);
      }
    };
    /** Every page of one read, from `cursor` on. */
    const read = async (cursor, limit) => {
      const pages = [];
      const updates = [];
      for (;;) {
        const page = await tail(cursor, limit);
        pages.push(page);
        if (page.status !== "ok") return { status: page.status, pages, updates, last: page };
        for (const u of page.updates) updates.push(u);
        cursor = page.cursor;
        if (!page.more) return { status: "ok", pages, updates, last: page };
      }
    };
    const out = await body({ tail, read });
    return {
      ...out,
      sessionUpdatesSent: notifications,
      maxChildProcessesDuringTail: maxChildrenDuringTail,
    };
  } finally {
    child.stdin.end();
    const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
    await exited;
    clearTimeout(kill);
  }
}

const bySession = (updates) => {
  const map = new Map();
  for (const u of updates) {
    let list = map.get(u.sessionId);
    if (!list) map.set(u.sessionId, (list = []));
    list.push(JSON.stringify(u));
  }
  return map;
};
const sum = (list) => list.reduce((a, b) => a + (b ?? 0), 0);
const pageTimes = (read) => ({
  pages: read.pages.length,
  updates: read.updates.length,
  mb: +(sum(read.pages.map((p) => p.bytes)) / 1e6).toFixed(1),
  clientMs: sum(read.pages.map((p) => p.ms)),
  agentMs: sum(read.pages.map((p) => p.agentMs)),
  firstPageAgentMs: read.pages[0]?.agentMs,
  otherPageAgentMsMax: Math.max(0, ...read.pages.slice(1).map((p) => p.agentMs ?? 0)),
  otherPageAgentMsAvg:
    read.pages.length > 1
      ? Math.round(sum(read.pages.slice(1).map((p) => p.agentMs)) / (read.pages.length - 1))
      : 0,
});

const failures = [];
const expect = (ok, what) => {
  if (!ok) failures.push(what);
  return ok;
};

let fullBy;
try {
  // A: the whole copy.
  writeCopy({});
  const hashBefore = copyHash();
  const a = await withAgent(async ({ tail, read }) => {
    const big = await read(undefined, BIG_PAGE);
    const again = await tail(big.last.cursor);
    const paged = await read(undefined, 2000);
    const byDefault = await read(undefined, undefined);
    const fewRecords = await read(big.last.cursor, 1);
    fullBy = bySession(big.updates);
    // A live process of the registry: this script, with its recorded start time.
    const start = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(process.pid)], {
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    })
      .toString()
      .trim();
    fs.writeFileSync(
      path.join(registry, `${process.pid}.json`),
      JSON.stringify({
        pid: process.pid,
        sessionId: S,
        cwd: args.cwd,
        kind: "interactive",
        entrypoint: "cli",
        status: "busy",
        procStart: start,
        startedAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );
    const heldUnchanged = await tail(big.last.cursor);
    const heldRead = await read(undefined, BIG_PAGE);
    fs.rmSync(path.join(registry, `${process.pid}.json`));
    const freeAgain = await tail(big.last.cursor);
    expect(again.status === "unchanged", "the same cursor answers unchanged");
    expect(
      JSON.stringify(paged.updates) === JSON.stringify(big.updates),
      "pages of 2000 equal the whole read",
    );
    expect(
      JSON.stringify(byDefault.updates) === JSON.stringify(big.updates),
      "default pages equal the whole read",
    );
    expect(
      big.last.held === undefined && again.held === undefined,
      "no held without a registry record",
    );
    expect(heldUnchanged.held?.entrypoint === "cli", "unchanged has held with a live record");
    expect(heldRead.last.held?.entrypoint === "cli", "the last page has held with a live record");
    expect(freeAgain.held === undefined, "no held after the record is gone");
    return {
      whole: {
        status: big.status,
        updates: big.updates.length,
        sessions: fullBy.size,
        agentMs: big.pages[0].agentMs,
        clientMs: big.pages[0].ms,
        mb: +(big.pages[0].bytes / 1e6).toFixed(1),
        cursorBytes: JSON.stringify(big.last.cursor).length,
      },
      sameCursor: { status: again.status, agentMs: again.agentMs, clientMs: again.ms },
      paged2000: {
        ...pageTimes(paged),
        equalToWhole: JSON.stringify(paged.updates) === JSON.stringify(big.updates),
      },
      pagedDefault: {
        ...pageTimes(byDefault),
        equalToWhole: JSON.stringify(byDefault.updates) === JSON.stringify(big.updates),
      },
      unchangedWithLimit1: { status: fewRecords.status, agentMs: fewRecords.pages[0].agentMs },
      held: {
        unchanged: heldUnchanged.held ?? null,
        lastPage: heldRead.last.held ?? null,
        afterRecordGone: freeAgain.held ?? null,
      },
    };
  });
  a.copyUnchanged = expect(copyHash() === hashBefore, "no file of the copy changes");
  console.log("A whole copy:", JSON.stringify(a));

  const parallel = parallelCut();
  const cuts = [
    ["B cut 30 root lines", { rootKeep: rootLines.length - 30 }],
    ...(parallel ? [["C cut inside a group of parallel tool calls", { rootKeep: parallel }]] : []),
    [
      "D cut 500 root lines and 200 lines of the biggest subagent",
      { rootKeep: rootLines.length - 500, subDrop: 200 },
    ],
    ["E cut 4000 root lines", { rootKeep: rootLines.length - 4000 }],
  ];
  for (const [name, cut] of cuts) {
    writeCopy(cut);
    const r = await withAgent(async ({ read }) => {
      const before = await read(undefined, undefined);
      grow();
      const delta = await read(before.last.cursor, undefined);
      const out = { cut: pageTimes(before), tail: { status: delta.status, ...pageTimes(delta) } };
      if (delta.status === "ok") {
        const cutBy = bySession(before.updates),
          deltaBy = bySession(delta.updates);
        let equal = 0;
        const bad = [];
        for (const [s, F] of fullBy) {
          const D = deltaBy.get(s) ?? [],
            C = cutBy.get(s) ?? [];
          const keep = F.length - D.length;
          const tailOk = keep >= 0 && D.every((x, i) => x === F[keep + i]);
          const headOk =
            keep >= 0 && C.length >= keep && F.slice(0, keep).every((x, i) => x === C[i]);
          if (tailOk && headOk) equal++;
          else
            bad.push({
              root: s === S,
              full: F.length,
              cut: C.length,
              tail: D.length,
              tailOk,
              headOk,
            });
        }
        out.sessions = fullBy.size;
        out.sessionsEqual = equal;
        out.mismatches = bad.slice(0, 6);
        out.tailSessionsNotInWhole = [...deltaBy.keys()].filter((s) => !fullBy.has(s)).length;
        expect(
          bad.length === 0 && out.tailSessionsNotInWhole === 0,
          `${name}: cut read plus tail equals the whole read`,
        );
      } else {
        expect(false, `${name}: the tail answers ok, not ${delta.status}`);
      }
      return out;
    });
    console.log(`${name}:`, JSON.stringify(r));
    expect(r.sessionUpdatesSent === 0, `${name}: no session/update`);
    expect(r.maxChildProcessesDuringTail === 0, `${name}: no Claude Code process during a tail`);
  }
  expect(a.sessionUpdatesSent === 0, "A: no session/update");
  expect(a.maxChildProcessesDuringTail === 0, "A: no Claude Code process during a tail");
} finally {
  fs.rmSync(WORK, { recursive: true, force: true });
  console.log("copy deleted:", !fs.existsSync(WORK));
}
console.log(failures.length === 0 ? "PASS" : `FAIL: ${failures.join("; ")}`);
process.exitCode = failures.length === 0 ? 0 : 1;
