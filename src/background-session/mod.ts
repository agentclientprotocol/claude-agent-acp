/**
 * The plugin that runs inside a background session, as source text: a compiled
 * executable has no files of its own to load it from.
 *
 * Its mod (`register.js`) dials the adapter's socket, whichever adapter owns it
 * now. It reports what the session does, and does what the adapter asks. Its
 * permission hook (`ask.mjs`) is a command, because a mod does not hear
 * permission requests: it holds the request open until an adapter answers.
 * `relay.mjs` is the session's end of an MCP server that lives in the adapter.
 * Claude Code gives up on a server that is away, so this one never is.
 */
export const PLUGIN_NAME = "acp-background";

const REGISTER = String.raw`
const SOCK = __SOCK__
const FILES = __FILES__
let epoch = null // the adapter that is attached
let queue = []
let sending = false
let turn = null // { turnId }
let step = null // { turnId, index, model, chunks } of the response that streams
let open = [] // rows whose tool calls have no result yet
let agents = [] // subagents that run
let model = null
let effort = null
let lastModel = null
let wanted = null // the permission mode the client picked
const asked = [] // recent asks: a PermissionRequest hook is not told its tool use
const records = new Map() // tool use -> structured result, which a row does not carry
const pageTools = new Map() // Claude's name of a tool that a page called -> its server and name
const pageResults = new Map() // tool use of a page's call -> its whole result
const launches = new Map() // tool use of an Agent call -> its input

async function call($, path, body, timeoutMs) {
  const r = await $.http.fetch('http://adapter' + path, {
    method: 'POST', body: JSON.stringify(body), socketPath: SOCK, timeoutMs,
  })
  if (!r.ok) throw new Error('adapter answered ' + r.status)
  return JSON.parse(r.text)
}
async function flush($) {
  if (sending) return
  sending = true
  while (queue.length > 0 && epoch !== null) {
    const events = queue
    queue = []
    try { await call($, '/events', { epoch, events }, 5000) } catch { epoch = null }
  }
  sending = false
}
// With no adapter attached an event is dropped: finished rows are in the
// transcript, and the snapshot carries what is not there yet.
function emit($, event) {
  if (epoch === null) return
  queue.push(event)
  void flush($)
}
const message = (e) => String((e && e.message) || e)
const native = (mode) => (mode === 'bypassPermissions' || mode === 'dontAsk' ? 'default' : mode)
async function currentMode($) {
  return (await $.state.get({ plugin: 'engine', key: 'mode' })).value
}

async function tell($, text) {
  await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
}

// A mod cannot set the mode. Plan mode has tools to enter and leave it. The
// other modes come with the answer to a permission request (see 'tool.check').
async function applyMode($) {
  const now = await currentMode($)
  if (wanted === null || now === native(wanted)) return
  if (wanted === 'plan') {
    const r = await $.tool.call({ tool: 'EnterPlanMode' })
    if (r.deny !== undefined) throw new Error(r.deny)
    // The model did not make the call, so it has not read this.
    await tell($, r.text)
  }
  else if (now === 'plan') {
    await call($, '/leave-plan', {}, 5000)
    const r = await $.tool.call({ tool: 'ExitPlanMode' })
    if (r.deny !== undefined) throw new Error(r.deny)
    await tell($, 'The user turned plan mode off. You can edit files and run commands again.')
  }
}
async function rewind($, at) {
  const id = await $.session.id()
  const rows = await $.session.messages({ id })
  if (!Array.isArray(rows)) throw new Error(rows.deny)
  const last = rows.findIndex((r) => r.handle === at)
  if (last < 0) throw new Error('No message found with message.uuid of ' + at)
  if (last === rows.length - 1) return
  const r = await $.session.load({ id, messages: rows.slice(0, last + 1) })
  if (r.skip !== undefined) throw new Error(r.skip)
}
async function connected($, server) {
  for (let i = 0; i < 25 && (await $.mcp.connect(server)).reason === 'pending'; i++) await $.clock.sleep(200)
}
// Claude Code asks for a user's "ask" rule on a screen that nobody sees, and takes
// no answer to it from the permission hook. A 'tool.check' hook has 20 minutes.
async function askUser($, ask, tool_input, signal) {
  const until = Date.now() + 19 * 60000
  while (!signal.aborted && Date.now() < until) {
    try {
      const answer = await call($, '/ask', { tool_name: ask.tool, tool_input, ask }, Math.min(600000, until - Date.now()))
      const { behavior, message } = answer.hookSpecificOutput.decision
      return { decision: behavior, reason: message }
    } catch { await $.clock.sleep(300) }
  }
  return { decision: 'deny', reason: 'Nobody answered the permission request.' }
}
// Of a tool that only pages have, Claude Code says just that Claude lacks it,
// so the user's rules are read here.
async function checkPageCall($, c) {
  await connected($, c.server)
  const { permissions = {} } = await $.settings.read()
  const covers = (rule) => new RegExp('^' + rule.replace(/[^\w*]/g, '\\$&').replaceAll('*', '.*') + '(__.*)?$').test(c.as)
  for (const decision of ['deny', 'ask', 'allow']) {
    const rule = (permissions[decision] ?? []).find(covers)
    if (rule) return { decision, rule, reason: 'The rule ' + rule + ' decides ' + c.as + '.' }
  }
  return { decision: 'ask' }
}
async function execute($, c) {
  switch (c.op) {
    case 'prompt': {
      // With 'wait: false' it enters the running turn at its next step.
      const r = await $.prompt.submit({ text: c.text, asUser: true, ...(c.steer && turn ? { wait: false } : {}) })
      if (r && r.drop) throw new Error(r.drop)
      return
    }
    case 'abort': return turn ? $.turn.abort({ turnId: turn.turnId }) : undefined
    case 'model': model = c.model; return
    case 'effort': effort = c.effort; return
    case 'mode': wanted = c.mode; return applyMode($)
    case 'rewind': return rewind($, c.at)
    case 'usage': return (await $.session.usage()).context
    case 'stopTask': {
      const r = await $.tool.call({ tool: 'TaskStop', task_id: c.taskId })
      if (r.deny !== undefined) throw new Error(r.deny)
      return
    }
    case 'checkedCall': {
      await connected($, c.server)
      pageTools.set(c.as, [c.server, c.tool])
      const r = await $.agent.call({ tool: c.as, input: c.args })
      if (r.deny !== undefined) throw new Error('The tool did not run: ' + r.deny)
      const id = (r.context ?? []).find((text) => pageResults.has(text))
      const result = pageResults.get(id)
      pageResults.delete(id)
      if (!result) throw new Error(r.text)
      return result
    }
    case 'mcpCheck': return checkPageCall($, c)
    case 'mcpCall': return $.mcp.call(c.server, c.tool, c.args, { asApp: true })
  }
  throw new Error('unknown command ' + c.op)
}
async function run($, c) {
  try {
    const result = await execute($, c)
    emit($, { t: 'reply', id: c.id, result })
  } catch (e) { emit($, { t: 'reply', id: c.id, error: message(e) }) }
}
async function poll($) {
  for (;;) {
    try {
      const r = await call($, '/commands', { epoch }, 30000)
      if (r.epoch !== epoch) {
        epoch = r.epoch
        queue = [{ t: 'hello', turn, step, open, agents, asked }]
        void flush($)
      }
      for (const c of r.commands) void run($, c)
    } catch { epoch = null; await $.clock.sleep(200) }
  }
}

export function register(on) {
  on('session.start', async ($, e, next) => { void poll($); return next(e) })
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      turn = { turnId: e.turnId }
      emit($, { t: 'turn' })
    }
    return next(e)
  })
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)
    const input = { ...e, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
    const mine = { turnId: e.turnId, index: e.index, model: input.model, chunks: [] }
    step = mine
    lastModel = input.model
    emit($, { t: 'step', turnId: e.turnId, index: e.index, model: input.model })
    const it = next(input)
    let r = await it.next()
    while (!r.done) {
      if (r.value.kind !== 'engine') {
        mine.chunks.push(r.value)
        emit($, { t: 'chunk', c: r.value })
      }
      yield r.value
      r = await it.next()
    }
    if (step === mine) step = null
    return r.value
  })
  // Claude Code gives the prompt an id of its own, just before its turn starts.
  on('session.append', { door: 'prompt' }, async ($, e, next) => {
    const text = e.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
    if (e.agentId === undefined) emit($, { t: 'prompt', uuid: e.uuid, text })
    return next(e)
  })
  // A prompt that entered the running turn is no prompt of its own, but a note to Claude.
  on('session.append', { door: 'delivery' }, async ($, e, next) => {
    const text = e.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
    if (e.agentId === undefined && e.message.name === 'queued_command') emit($, { t: 'steered', uuid: e.uuid, text })
    return next(e)
  })
  // Claude Code skips a mod on some doors; and tells the model so. These doors it hears.
  on('session.append', { door: ['response', 'tool-result'] }, async ($, e, next) => {
    const out = await next(e)
    const row = { t: 'row', uuid: e.uuid, message: e.message, model: e.origin && e.origin.model, agentId: e.agentId }
    const ids = (type, key) => e.message.content.filter((b) => b.type === type).map((b) => b[key])
    if (ids('tool_use', 'id').length > 0) open.push(row)
    const done = ids('tool_result', 'tool_use_id')
    if (done.length > 0) open = open.filter((r) => !r.message.content.some((b) => done.includes(b.id)))
    if (done.length === 1 && records.has(done[0])) row.result = records.get(done[0])
    for (const id of done) records.delete(id)
    emit($, row)
    return out
  })
  on('tool.call', async ($, e, next) => {
    if (next.origin.plugin !== 'engine') return next(e) // a page's
    const { tool, tool_use_id, agentId, ...input } = e
    if (tool === 'Agent') launches.set(tool_use_id, input)
    // The adapter's hooks observe: an adapter that does not answer holds nothing up.
    const hook = (hook_event_name, more) => epoch === null ? undefined
      : call($, '/hook', { hook_event_name, tool_name: tool, tool_use_id, tool_input: input, agent_id: agentId, ...more }, 3000).catch(() => {})
    await hook('PreToolUse')
    const r = await next(e)
    launches.delete(tool_use_id)
    const agent = tool === 'Agent' && agents.find((a) => a.toolUseId === tool_use_id)
    // Claude Code picks the background for an agent that did not ask for it.
    if (agent && !agent.background && r.result && r.result.isAsync) {
      agent.background = true
      emit($, { t: 'agentBackground', agent })
    }
    if (r.result !== undefined && !r.isError) await hook('PostToolUse', { tool_response: r.result })
    if (r.result !== undefined) records.set(tool_use_id, r.result)
    return r
  }).catch(($, e, next) => next(e))
  // Claude Code allowed a page's call. The page gets the whole result, not what Claude reads of it.
  on('tool.run', { tool: /^mcp__/ }, async ($, e, next) => {
    if (next.origin.plugin === 'engine' || !pageTools.has(e.tool)) return next(e)
    const { tool, tool_use_id, agentId, ...input } = e
    const result = await $.mcp.call(...pageTools.get(tool), input, { asApp: true })
    pageResults.set(tool_use_id, result)
    return { result: result.content, context: [tool_use_id] }
  })
  on('agent.spawn', async ($, e, next) => {
    const r = await next(e)
    if (r.agentId !== undefined) {
      const launch = launches.get(e.tool_use_id)
      const agent = {
        agentId: r.agentId, toolUseId: e.tool_use_id, prompt: e.prompt,
        description: e.description, subagentType: e.subagentType, background: !!(launch && launch.run_in_background),
      }
      agents.push(agent)
      emit($, { t: 'agent', agent })
    }
    return r
  })
  on('agent.report', async ($, e, next) => {
    const agent = agents.find((a) => a.agentId === e.agentId)
    agents = agents.filter((a) => a !== agent)
    if (agent) emit($, { t: 'agentEnd', agent, status: e.status, text: e.text })
    return next(e)
  })
  on('tool.check', async ($, e, next) => {
    const r = await next(e)
    const page = next.origin.plugin !== 'engine'
    // The mod's own MCP call passes here too, and is decided already.
    if (!e.tool_use_id || (page && !e.tool_use_id.startsWith('toolu_plugin_agent_'))) return r
    // The prompt's own images and documents, which the adapter wrote there.
    if (e.tool === 'Read' && r.decision === 'ask' && e.input.file_path.startsWith(FILES) && !e.input.file_path.includes('..')) return { decision: 'allow' }
    const now = await currentMode($)
    const target = native(wanted ?? now)
    const switching = now !== target && target !== 'plan' && now !== 'plan' && e.agentId === undefined
    // The answer to a request carries the switch. A read that is allowed anyway
    // takes it unseen; until then nothing that the stricter mode asks for runs unasked.
    const quiet = switching && r.decision === 'allow' && e.isReadOnly === true
    const raise = quiet || (switching && target === 'default' && r.decision === 'allow')
    if (r.decision !== 'ask' && !raise) return r
    const a = { tool: e.tool, input: JSON.stringify(e.input), id: e.tool_use_id, agentId: e.agentId, page, quiet, setMode: switching ? target : undefined }
    if (r.rule && r.decision === 'ask') return askUser($, { ...a, setMode: undefined }, e.input, next.signal)
    asked.push(a)
    if (asked.length > 50) asked.shift()
    emit($, { t: 'asked', a })
    return raise ? { decision: 'ask' } : r
  })
  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      const { context, cost } = await $.session.usage()
      emit($, { t: 'done', reason: e.reason, answer: e.answer, durationMs: e.durationMs, usage: e.usage, context, costUsd: cost && cost.usd, model: lastModel })
      turn = null
      step = null
      open = open.filter((r) => r.agentId !== undefined)
    }
    return next(e)
  })
}
`;

const ASK = String.raw`
import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
let input = "";
for await (const c of process.stdin) input += c;
const ask = () => new Promise((resolve, reject) => {
  const req = request({ socketPath: __SOCK__, path: "/ask", method: "POST" }, async (res) => {
    try {
      let body = "";
      for await (const c of res) body += c;
      if (res.statusCode === 200 && res.complete) resolve(body);
      else reject(new Error("no answer"));
    } catch (e) { reject(e); }
  });
  req.on("error", reject);
  req.end(input);
});
// With no adapter attached, or when the one that was asked goes away, it dials again.
for (;;) {
  try { process.stdout.write(await ask()); break; } catch { await sleep(300); }
}
`;

const RELAY = String.raw`
import { request } from "node:http";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
const path = "/mcp/" + encodeURIComponent(process.argv[2]);
const running = new Map(); // request id -> what stops it
const write = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const header = (value) => /^[\x21-\x7e]+$/.test(value) ? value : "=?base64?" + Buffer.from(value).toString("base64") + "?=";
const post = (message, signal, sent) => new Promise((resolve, reject) => {
  const { method, params = {} } = message;
  const name = method === "resources/read" ? params.uri : params.name;
  const headers = {
    "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-method": method,
    "mcp-protocol-version": (params._meta ?? {})["io.modelcontextprotocol/protocolVersion"] ?? "",
    ...(typeof name === "string" ? { "mcp-name": header(name) } : {}),
  };
  const req = request({ socketPath: __SOCK__, path, method: "POST", headers, signal }, async (res) => {
    try {
      res.setEncoding("utf8");
      let text = "";
      let answered = false;
      const take = (json) => { const m = JSON.parse(json); answered ||= m.id === message.id && m.method === undefined; write(m); };
      const events = String(res.headers["content-type"]).startsWith("text/event-stream");
      for await (const part of res) {
        text += part;
        for (let end; events && (end = text.indexOf("\n\n")) >= 0; text = text.slice(end + 2)) {
          const data = text.slice(0, end).split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("\n");
          if (data.trim()) take(data);
        }
      }
      if (!events && text) take(text);
      if (answered) resolve(); else reject(new Error("The adapter went away"));
    } catch (e) { reject(e); }
  });
  req.on("socket", (socket) => socket.once("connect", sent));
  req.on("error", reject);
  req.end(JSON.stringify(message));
});
// With no adapter attached a request waits for one. A tool call that an adapter
// took may have run, so it is not sent twice.
const relay = async (message) => {
  const stop = new AbortController();
  running.set(message.id, stop);
  for (;;) {
    let taken = false;
    try { await post(message, stop.signal, () => { taken = true; }); break; } catch (e) {
      if (stop.signal.aborted) break;
      if (taken && message.method === "tools/call") {
        write({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "The client disconnected during the call. It may have run." } });
        break;
      }
      await sleep(300);
    }
  }
  running.delete(message.id);
};
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const message = JSON.parse(line);
  if (message.method === "notifications/cancelled") running.get(message.params.requestId)?.abort();
  else if (message.id !== undefined && message.method) void relay(message);
}
process.exit(0);
`;

/** A week: the longest a request waits for a person. */
const ASK_TIMEOUT_SECONDS = 604_800;

/** How to run a script: `BUN_BE_BUN` lets the compiled executable do it, and Node ignores it. */
export const SCRIPT_ENV = { BUN_BE_BUN: "1" };

/** The plugin's files by their path, for the session that dials `socket`. */
export function pluginFiles(socket: string, files: string): Record<string, string> {
  const fill = (source: string) =>
    source
      .replaceAll("__SOCK__", () => JSON.stringify(socket))
      .replaceAll("__FILES__", () => JSON.stringify(files));
  const command = `BUN_BE_BUN=1 "${process.execPath}" "\${CLAUDE_PLUGIN_ROOT}/hooks/ask.mjs"`;
  return {
    ".claude-plugin/plugin.json": JSON.stringify({ name: PLUGIN_NAME, version: "1.0.0" }),
    "hooks/hooks.json": JSON.stringify({
      modules: ["./register.js"],
      hooks: {
        PermissionRequest: [
          { hooks: [{ type: "command", command, timeout: ASK_TIMEOUT_SECONDS }] },
        ],
      },
    }),
    "hooks/register.js": fill(REGISTER),
    "hooks/ask.mjs": fill(ASK),
    "relay.mjs": fill(RELAY),
  };
}
