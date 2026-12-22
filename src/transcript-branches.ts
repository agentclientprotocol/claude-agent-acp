import type { SessionMessage, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";

/** One record of a transcript file, with the fields that the branch order reads. */
type TranscriptRecord = SessionStoreEntry & {
  uuid?: unknown;
  parentUuid?: unknown;
  isSidechain?: unknown;
  agentId?: unknown;
  message?: unknown;
};

/**
 * The history of a transcript with each record of a model reply's branches,
 * in file order. `chain` is what the SDK read from `entries`, and `read`
 * reads the history from other entries in the same way.
 *
 * Claude Code writes each tool_use block of one model reply as its own
 * record, and parents the result of each call on the record of that call. A
 * record that comes with a result, such as the text of a Skill, has that
 * result as parent. So parallel calls make one branch per call. The SDK reads
 * one chain, from the last record back by `parentUuid`, and adds some of the
 * other records of the reply after the last chain record of the reply. So a
 * new record can move a record of the reply or drop it from the history:
 *
 * - a third tool_use of the reply, with the second result as parent, moves
 *   the first result after it;
 * - the second result drops a record whose parent is the first result.
 *
 * The earlier history is then no prefix of the later one, and a record that
 * a client got is gone. Here each reply of the chain keeps every record that
 * grows from its records, up to the next reply, in file order, as Claude
 * Code appended them. A record whose branch leads to another reply is an
 * other history, such as the prompt before a rewind, and stays out. A
 * record that Claude Code wrote after the next record of the chain, or after
 * the last record of the chain, stays out too: it would go before a record
 * that a client already got. A later read adds a record of the second kind
 * when a record after it comes.
 *
 * The SDK still converts and selects the records: they go back to `read`
 * with the `parentUuid` of each record of a changed reply set to the record
 * before it in file order. The result is `chain` when no reply changes, or
 * when `read` drops a message of `chain` or gives another order.
 */
export async function withReplyBranches(
  entries: readonly SessionStoreEntry[],
  chain: SessionMessage[],
  read: (entries: SessionStoreEntry[]) => Promise<SessionMessage[]>,
): Promise<SessionMessage[]> {
  const plan = replyBranchOrder(
    entries,
    chain.map((message) => message.uuid),
  );
  if (!plan) return chain;
  const history = await read(plan.entries);
  // The SDK leaves out some records, such as a meta prompt of the main thread.
  // The result must keep each message of `chain`, in the planned order.
  const kept = new Set(history.map((message) => message.uuid));
  if (chain.some((message) => !kept.has(message.uuid))) return chain;
  let at = 0;
  for (const message of history) {
    while (at < plan.order.length && plan.order[at] !== message.uuid) at++;
    if (at === plan.order.length) return chain;
    at++;
  }
  return history;
}

/**
 * The record order of {@link withReplyBranches} for the SDK chain `chain`
 * (its uuids), and the entries to read it from. Undefined when the chain
 * already has that order.
 */
export function replyBranchOrder(
  entries: readonly SessionStoreEntry[],
  chain: readonly string[],
): { order: string[]; entries: SessionStoreEntry[] } | undefined {
  const records = entries as readonly TranscriptRecord[];
  const byUuid = new Map<string, TranscriptRecord>();
  const position = new Map<string, number>();
  const children = new Map<string, string[]>();
  const replies = new Map<string, string[]>();
  records.forEach((record, index) => {
    if (typeof record.uuid !== "string") return;
    if (!byUuid.has(record.uuid) && typeof record.parentUuid === "string") {
      const siblings = children.get(record.parentUuid);
      if (siblings) siblings.push(record.uuid);
      else children.set(record.parentUuid, [record.uuid]);
    }
    if (!byUuid.has(record.uuid)) {
      const id = replyId(record);
      if (id !== undefined) {
        const members = replies.get(id);
        if (members) members.push(record.uuid);
        else replies.set(id, [record.uuid]);
      }
    }
    byUuid.set(record.uuid, record);
    if (!position.has(record.uuid)) position.set(record.uuid, index);
  });
  const inChain = new Set(chain);
  const order: string[] = [];
  /** The records of each changed reply, of every type, in file order. */
  const relinked: { region: string[]; next?: string }[] = [];
  const done = new Set<string>();
  for (let at = 0; at < chain.length;) {
    const record = byUuid.get(chain[at]!);
    const id = record && replyId(record);
    if (!record || id === undefined || done.has(id)) {
      order.push(chain[at]!);
      at++;
      continue;
    }
    done.add(id);
    const region = growth(record, id);
    let end = at;
    while (end < chain.length && region.has(chain[end]!)) end++;
    const run = chain.slice(at, end);
    // A record that Claude Code wrote after the next record of the chain would
    // go before a record that a client already got, so it stays out. So does a
    // record after the last one of the chain: the SDK ends the history at the
    // record that it chose, and a later read adds the record after it.
    // The SDK can move an earlier record of the run to its end, so the newest
    // record of the run sets the limit, not the last one.
    const limit =
      end < chain.length
        ? position.get(chain[end]!)!
        : Math.max(...run.map((uuid) => position.get(uuid)!)) + 1;
    const sorted = [...region]
      .filter((uuid) => inChain.has(uuid) || position.get(uuid)! < limit)
      .sort((a, b) => position.get(a)! - position.get(b)!);
    const messages = sorted.filter((uuid) => isMessage(byUuid.get(uuid)!));
    // A record of the reply that the chain has at another place: keep the SDK order.
    const inRun = new Set(run);
    const inMessages = new Set(messages);
    if (messages.some((uuid) => inChain.has(uuid) && !inRun.has(uuid))) return undefined;
    if (run.some((uuid) => !inMessages.has(uuid))) return undefined;
    order.push(...messages);
    if (messages.length !== run.length || messages.some((uuid, index) => uuid !== run[index])) {
      relinked.push({ region: sorted, next: chain[end] });
    }
    at = end;
  }
  if (relinked.length === 0) return undefined;

  const replaced = new Map<TranscriptRecord, TranscriptRecord>();
  const relink = (uuid: string, parentUuid: string) => {
    const record = byUuid.get(uuid)!;
    replaced.set(record, { ...(replaced.get(record) ?? record), parentUuid });
  };
  for (const { region, next } of relinked) {
    for (let index = 1; index < region.length; index++) relink(region[index]!, region[index - 1]!);
    if (next !== undefined) relink(next, region.at(-1)!);
  }
  return {
    order,
    entries: records.map((record) => replaced.get(record) ?? record),
  };

  /**
   * The records of the reply `id` of `first`, and each record of the same
   * agent that grows from them up to the next reply. A record outside the
   * chain whose branch reaches another reply is left out, with its branch.
   */
  function growth(first: TranscriptRecord, id: string): Set<string> {
    const region = new Set(replies.get(id)!.filter((uuid) => sameAgent(byUuid.get(uuid)!, first)));
    const queue = [...region];
    /** Whether the branch of each visited record reaches a record of another reply. */
    const leads = new Map<string, boolean>();
    const leadsElsewhere = (start: string): boolean => {
      // A walk with a stack: a branch can be thousands of records long.
      const stack: [string, boolean][] = [[start, false]];
      const entered = new Set<string>();
      while (stack.length > 0) {
        const [uuid, expanded] = stack.pop()!;
        if (expanded) {
          leads.set(
            uuid,
            (children.get(uuid) ?? []).some((child) => leads.get(child) === true),
          );
          continue;
        }
        // A record seen before, or a cycle of `parentUuid` links.
        if (leads.has(uuid) || entered.has(uuid)) continue;
        entered.add(uuid);
        const other = replyId(byUuid.get(uuid)!);
        if (other !== undefined && other !== id) {
          leads.set(uuid, true);
          continue;
        }
        stack.push([uuid, true]);
        for (const child of children.get(uuid) ?? []) stack.push([child, false]);
      }
      return leads.get(start) === true;
    };
    while (queue.length > 0) {
      for (const child of children.get(queue.shift()!) ?? []) {
        if (region.has(child)) continue;
        const record = byUuid.get(child)!;
        const other = replyId(record);
        if (other !== undefined && other !== id) continue;
        if (!sameAgent(record, first)) continue;
        // A prompt outside the chain is a prompt that the user left, such as
        // the prompt before an edit or a rewind.
        if (!inChain.has(child) && (isPrompt(record) || leadsElsewhere(child))) continue;
        region.add(child);
        queue.push(child);
      }
    }
    return region;
  }
}

/** The `message.id` of the model reply of an assistant record, or undefined. */
function replyId(record: TranscriptRecord): string | undefined {
  if (record.type !== "assistant") return undefined;
  const id = (record.message as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" ? id : undefined;
}

/** Whether `record` is a prompt: a user record with no tool result that is not a meta record. */
function isPrompt(record: TranscriptRecord): boolean {
  if (record.type !== "user" || (record as { isMeta?: unknown }).isMeta === true) return false;
  const content = (record.message as { content?: unknown } | null | undefined)?.content;
  return !(
    Array.isArray(content) &&
    content.some((block) => (block as { type?: unknown } | null)?.type === "tool_result")
  );
}

/** Whether the SDK gives `record` as a message of the history. */
function isMessage(record: TranscriptRecord): boolean {
  return record.type === "user" || record.type === "assistant";
}

/** Whether two records belong to one thread: the main thread or one subagent. */
function sameAgent(a: TranscriptRecord, b: TranscriptRecord): boolean {
  return (a.isSidechain === true) === (b.isSidechain === true) && a.agentId === b.agentId;
}
