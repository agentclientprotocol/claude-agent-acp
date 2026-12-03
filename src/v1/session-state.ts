/** The session state report of AIR, see "Session state report" in `docs/air-extensions.md`. */
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import type {
  HookCallback,
  SDKBackgroundTasksChangedMessage,
  SDKSessionStateChangedMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  AIR_SESSION_STATE_CAPABILITY,
  clientSupportsAirCapability,
  withAirMeta,
} from "../air-extension.js";
import { friendlyTaskType } from "../async-tasks.js";

type BackgroundWork = { type: string; title: string };

/**
 * One report serves one Claude Code process, so it starts with no background
 * task, as that process does.
 */
export class SessionStateReport {
  private tasks: BackgroundWork[] = [];
  private atStop?: BackgroundWork[];
  /** Undefined while the scheduled wake-ups at the end of the last model cycle are not known. */
  private scheduled?: BackgroundWork[];

  static forClient(capabilities: unknown): SessionStateReport | undefined {
    return clientSupportsAirCapability(capabilities, AIR_SESSION_STATE_CAPABILITY)
      ? new SessionStateReport()
      : undefined;
  }

  backgroundTasksChanged(tasks: SDKBackgroundTasksChangedMessage["tasks"]): void {
    // The SDK asks a host to leave an `ambient` task out of activity indicators.
    this.tasks = tasks
      .filter((task) => !task.ambient)
      .map((task) => ({ type: friendlyTaskType(task.task_type), title: task.description }));
  }

  /**
   * The input of the `Stop` hook is the only place where Claude Code names the
   * scheduled wake-ups of a session (`session_crons`: a ScheduleWakeup, a cron
   * task, a `/loop`).
   */
  readonly stopHook: HookCallback = async (input) => {
    if (input.hook_event_name === "Stop") {
      this.atStop = input.session_crons?.map((cron) => ({ type: "scheduled", title: cron.prompt }));
    }
    return { continue: true };
  };

  /**
   * Claude Code runs the `Stop` hook of a model cycle before it sends the
   * result of the cycle, but nothing ties the two together here: the SDK calls
   * the hook when it reads the request, and this runs when the consumer reaches
   * the result. A consumer that is a whole model cycle behind takes the
   * wake-ups of the next cycle.
   */
  resultArrived(): void {
    this.scheduled = this.atStop;
    this.atStop = undefined;
  }

  stateChanged(state: SDKSessionStateChangedMessage["state"]): SessionNotification["update"] {
    // A model cycle runs: the wake-ups at its end are not known yet.
    if (state !== "idle") this.scheduled = undefined;
    return {
      sessionUpdate: "session_info_update",
      _meta: withAirMeta(undefined, AIR_SESSION_STATE_CAPABILITY, {
        state,
        ...(this.scheduled && { background: [...this.tasks, ...this.scheduled] }),
      }),
    };
  }

  ended(): SessionNotification["update"] {
    return {
      sessionUpdate: "session_info_update",
      _meta: withAirMeta(undefined, AIR_SESSION_STATE_CAPABILITY, { state: "ended" }),
    };
  }
}
