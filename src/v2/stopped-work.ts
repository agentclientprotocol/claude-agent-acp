/**
 * The work of an ACP v2 session that a `session/cancel` stopped before
 * the client saw it, and the reach of the cancel's interrupt.
 *
 * Claude Code can start a model cycle on its own, such as after a background
 * task ends. A `status: requesting` frame comes first. When a cancel comes
 * after that frame and before the cycle shows anything, the cycle is dropped:
 * its output and states do not go out, and its permission requests are denied.
 *
 * The interrupt stops whatever Claude Code runs when it arrives, which can be
 * a cycle that the session reads only after the cancel. That cycle ends with
 * an aborted result, which reports `cancelled`. Only the next result can be
 * that cycle's after a cancel of an idle session, and the next two after a
 * cancel of open work (the open cycle can end before the interrupt arrives).
 * The start of a prompt, or an idle that follows no result, ends that reach
 * sooner. A later aborted result, such as of an interrupt from Claude Code's
 * remote control, then reports as it would without the cancel.
 */
import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { isAbortedResult } from "../result-end.js";

export class StoppedWork {
  /** Whether Claude Code runs dropped work: its output goes nowhere. */
  dropping = false;
  /** The prompts that Claude Code took in since the last result. */
  private readonly startedSinceResult = new Set<string>();
  /**
   * Whether the late result of a dead turn may still come: Claude Code sent
   * `cancelled` for a prompt that it had started, before any result. The v1
   * core calls such a prompt a zombie.
   */
  private deadTurnResult = false;
  /**
   * How many of the next results a cancel's interrupt can end, until Claude
   * Code shows what it stopped: 2 after a cancel of open work, whose result
   * can come before the interrupt arrives and stops the next cycle, and 1
   * after a cancel of an idle session (the cycle that Claude Code runs when
   * it arrives).
   */
  private interruptReach = 0;
  /**
   * Whether a model request started since the last result: a `status:
   * requesting` frame, which starts each one.
   */
  modelRequestSinceResult = false;

  /**
   * A cancel. `foreground` is whether the client sees work running. A cycle
   * that Claude Code started while the client saw none is dropped.
   */
  cancelled(foreground: boolean): void {
    if (!foreground && this.modelRequestSinceResult) this.dropping = true;
    this.interruptReach = foreground ? 2 : 1;
  }

  /** The interrupt failed: Claude Code stops nothing. */
  interruptFailed(): void {
    this.interruptReach = 0;
  }

  /**
   * Claude Code takes in the prompt `uuid` (its `started` frame or echo). It
   * runs one thing at a time: what the last cancel stopped has ended, and a
   * dead turn's late result came before this prompt started.
   */
  promptStarted(uuid: string): void {
    this.startedSinceResult.add(uuid);
    this.dropping = false;
    this.deadTurnResult = false;
    this.interruptReach = 0;
  }

  /**
   * Claude Code cancelled the prompt `uuid`. If the prompt had started and no
   * result came since, its turn died. The result of that turn can still come,
   * and ends nothing.
   */
  promptCancelled(uuid: string): void {
    if (this.startedSinceResult.delete(uuid)) this.deadTurnResult = true;
  }

  /**
   * A result that is not a placeholder. Returns whether it ends dropped work,
   * or is the late result of a dead turn (see {@link promptCancelled}), and
   * whether it ends work that the interrupt stopped (an aborted result after
   * a cancel).
   */
  result(result: SDKResultMessage): { dropped: boolean; interrupted: boolean } {
    this.modelRequestSinceResult = false;
    this.startedSinceResult.clear();
    // An aborted result shows what the interrupt stopped. Another one uses up
    // one result of its reach (see `interruptReach`).
    const aborted = this.interruptReach > 0 && isAbortedResult(result);
    this.interruptReach = aborted ? 0 : Math.max(0, this.interruptReach - 1);
    const dropped = this.dropping || this.deadTurnResult;
    this.deadTurnResult = false;
    this.dropping = false;
    return { dropped, interrupted: aborted && !dropped };
  }

  /**
   * Claude Code went idle, other than right after a result: what it ran has
   * ended, and so has the interrupt's reach.
   */
  idle(): void {
    this.interruptReach = 0;
    this.modelRequestSinceResult = false;
    // A dead turn's result comes before Claude Code goes idle, or never.
    this.deadTurnResult = false;
    this.startedSinceResult.clear();
    this.dropping = false;
  }
}
