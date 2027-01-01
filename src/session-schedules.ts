import type { HookCallback, Options } from "@anthropic-ai/claude-agent-sdk";

/**
 * Session schedules that this query observed. A missing Stop hook or field
 * leaves the last observation intact. This is not a cold-resume inventory.
 */
export class SessionSchedules {
  private scheduledIds = new Set<string>();
  private unconfirmedWakeup = false;
  private changed = false;

  /** The hooks only capture data. The session publishes it on the SDK stream. */
  hooks(): Pick<NonNullable<Options["hooks"]>, "Stop" | "PostToolUse"> {
    const stop: HookCallback = async (input) => {
      if (input.hook_event_name === "Stop" && Array.isArray(input.session_crons)) {
        const ids = input.session_crons.map((schedule) => schedule?.id);
        if (ids.every((id) => typeof id === "string" && id.length > 0)) {
          this.replace(new Set(ids));
        }
      }
      return {};
    };
    const tool: HookCallback = async (input) => {
      if (input.hook_event_name !== "PostToolUse") return {};
      const response = input.tool_response as {
        id?: unknown;
        scheduledFor?: unknown;
        stopped?: unknown;
        cancelledWakeups?: unknown;
      } | null;
      if (input.tool_name === "ScheduleWakeup") {
        // The successful tool response identifies the wakeup time but not its
        // job id. The next Stop replaces this observation with the job ids.
        this.recordWakeup(response);
      } else if (typeof response?.id === "string" && response.id.length > 0) {
        if (input.tool_name === "CronCreate" && !this.scheduledIds.has(response.id)) {
          this.scheduledIds.add(response.id);
          this.changed = true;
        } else if (input.tool_name === "CronDelete" && this.scheduledIds.delete(response.id)) {
          this.changed = true;
        }
      }
      return {};
    };
    return {
      Stop: [{ hooks: [stop] }],
      PostToolUse: [{ matcher: "CronCreate|CronDelete|ScheduleWakeup", hooks: [tool] }],
    };
  }

  get ids(): ReadonlySet<string> {
    return this.scheduledIds;
  }

  get pendingWakeup(): boolean {
    return this.unconfirmedWakeup;
  }

  takeChanges(): boolean {
    const changed = this.changed;
    this.changed = false;
    return changed;
  }

  clear(): void {
    this.replace(new Set());
  }

  private replace(ids: Set<string>): void {
    this.changed ||=
      this.unconfirmedWakeup ||
      ids.size !== this.scheduledIds.size ||
      [...ids].some((id) => !this.scheduledIds.has(id));
    this.scheduledIds = ids;
    this.unconfirmedWakeup = false;
  }

  private recordWakeup(
    response: { scheduledFor?: unknown; stopped?: unknown; cancelledWakeups?: unknown } | null,
  ): void {
    if (
      response?.stopped === true &&
      typeof response.cancelledWakeups === "number" &&
      response.cancelledWakeups > 0 &&
      this.unconfirmedWakeup
    ) {
      this.unconfirmedWakeup = false;
      this.changed = true;
    } else if (
      typeof response?.scheduledFor === "number" &&
      Number.isFinite(response.scheduledFor) &&
      response.scheduledFor > 0 &&
      !this.unconfirmedWakeup
    ) {
      this.unconfirmedWakeup = true;
      this.changed = true;
    }
  }
}
