import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { AsyncTaskRuntime } from "../async-tasks.js";

/** Stops one Claude background task without cancelling the parent prompt turn. */
export const ASYNC_TASK_STOP_METHOD = "_session/async_task/stop";

export type AsyncTaskStopRequest = {
  sessionId: string;
  asyncTaskId: string;
};

export type AsyncTaskStopResponse = {
  stopped: boolean;
};

export function parseAsyncTaskStopRequest(value: unknown): AsyncTaskStopRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw RequestError.invalidParams(undefined, "async task stop params must be an object");
  }
  const params = value as Record<string, unknown>;
  const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
  const asyncTaskId = typeof params.asyncTaskId === "string" ? params.asyncTaskId.trim() : "";
  if (!sessionId) {
    throw RequestError.invalidParams(
      undefined,
      "async task stop params require a non-empty sessionId",
    );
  }
  if (!asyncTaskId) {
    throw RequestError.invalidParams(
      undefined,
      "async task stop params require a non-empty asyncTaskId",
    );
  }
  return { sessionId, asyncTaskId };
}

/** The part of a queued prompt turn that the stop of an autonomous turn reads. */
export type WaitingPrompt = { promptUuid: string; settled?: boolean; commandStarted?: boolean };

/** The prompts in `turnQueue` that still await their turn. */
export function waitingPrompts<T extends WaitingPrompt>(turnQueue: readonly T[] | undefined): T[] {
  return (turnQueue ?? []).filter((turn) => !turn.settled);
}

/**
 * Whether an interrupt of the running autonomous turn leaves `waiting` to run
 * next. A prompt still in Claude Code's queue survives it and is listed in the
 * receipt's `still_queued`. A prompt that a `started` lifecycle frame says the
 * CLI already dispatched into a turn may be part of the interrupted turn, and
 * without lifecycle frames the adapter cannot tell which case a prompt is in.
 */
export function interruptKeepsWaitingPrompts(
  session: { msgLifecycleV1?: boolean },
  waiting: readonly WaitingPrompt[],
): boolean {
  return (
    waiting.length === 0 ||
    (session.msgLifecycleV1 === true && waiting.every((turn) => !turn.commandStarted))
  );
}

/**
 * Interrupts the running autonomous turn for a stop. The turn's aborted result
 * is owed to the stop from before the interrupt, so a failed interrupt rolls
 * the debt back.
 */
export async function interruptAutonomousTurn(
  query: { interrupt(): Promise<{ still_queued?: readonly string[] } | undefined> },
  asyncTasks: Pick<
    AsyncTaskRuntime,
    "autonomousTurnInterrupting" | "autonomousTurnInterruptFailed"
  >,
  waiting: readonly WaitingPrompt[],
  logger: { log(message: string): void },
): Promise<void> {
  asyncTasks.autonomousTurnInterrupting();
  let receipt;
  try {
    receipt = await query.interrupt();
  } catch (error) {
    asyncTasks.autonomousTurnInterruptFailed();
    throw error;
  }
  if (Array.isArray(receipt?.still_queued)) {
    const stillQueued = new Set(receipt.still_queued);
    for (const turn of waiting) {
      if (stillQueued.has(turn.promptUuid)) continue;
      // Not an error: the prompt may also be one the CLI has not read
      // into its queue yet, and it then runs next as usual.
      logger.log(
        `Prompt ${turn.promptUuid} is not in the interrupt receipt's still_queued: Claude Code may have taken it into the interrupted turn, which then ends with the interrupted result.`,
      );
    }
  }
}
