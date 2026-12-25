/**
 * Restarts of a v2 session's query: a new
 * query resumes the same Claude session under the same id, and takes over
 * from the old one between turns.
 *
 * Claude Code reads the LLM route (the env of a provider or a gateway login)
 * and its account once, when its process starts. So a query must start again
 * when either changes:
 *
 * - The route: `providers/set`, `providers/disable`, and an `auth/logout`
 *   that drops a provider or a gateway login. Each live session restarts at
 *   its next turn boundary: no turn is open, no prompt of the session waits
 *   to go to Claude Code or in its queue, and no subagent runs.
 *   A session at a turn boundary restarts right away, and the
 *   request that changed the route answers once it did. A busy session's
 *   restart is due at its next turn boundary, which the request does not
 *   wait for: until then the session keeps its query, and its prompts go to
 *   that query under the old route (the provider RFD lets an Agent leave
 *   running sessions on it). That restart starts under the route in force
 *   when it runs. A session whose query start read the route before the
 *   change, and that became live after it, restarts the same way once its
 *   setup response went out.
 *   A session that cannot start again stops: its requests then fail with
 *   what happened, until a resume starts it again.
 *   A `providers/set` that keeps the env and changes only the model list
 *   restarts no session at a turn boundary, which takes the model list in
 *   its running query. A busy session, one whose restart or model list
 *   refresh still runs, one whose refresh fails, and one whose setup has not
 *   answered yet restart instead (see {@link SessionRestarts.refreshModels}).
 * - The additional directories: a resume can replace them only at a work
 *   boundary. It waits for the restart before reporting success. Claude Code
 *   reads workspace roots at process start; flag settings cannot replace them.
 * - The account, under `--hide-claude-auth` (see `subscription-guard.ts`):
 *   the next prompt that finds the session at a turn boundary restarts it
 *   first, so the guard judges the new account. If the restart fails, such
 *   as when the guard refuses the account, the prompt fails with its error
 *   and the session stays as it was, for a retry after a sign-in.
 * - A rewind (`session/rewind`, see `session-rewind.ts`): Claude Code cuts
 *   a conversation only when it resumes it, so the new query resumes at the
 *   rewind point. The rewind cancelled the session's work before, and the
 *   restart does not wait for the subagents: they end with the old query.
 *
 * The new query starts before the old one ends, so a failed start leaves the
 * session as it was. The old one ends at its next turn boundary after that,
 * so work that started on it during the start, such as a turn that Claude
 * Code started on its own, is not cut. Retirement ends background commands
 * and tool tasks with the old query; it does not wait for them to finish.
 * Only a rewind's restart waits for the old Claude Code process to exit.
 * The new query starts without
 * the effort of the setup's `_meta`, and the client's choices are set again
 * on it (`SessionConfig.restoreFrom`), which then reports its options in a
 * `config_option_update`. Ending the old query withdraws its MCP OAuth
 * runs, and the new one starts OAuth for the setup's MCP servers that still
 * need it, as a setup does. One restart of a session runs at
 * a time: a route restart waits for an account restart that runs, as for a
 * busy session.
 *
 * Prompts wait only for a restart that runs, from the new query's start to
 * the old one's end, and go to the new query, and for a model list refresh
 * or a rewind that runs. A `session/cancel` or `session/close` answers them with -32800,
 * and stops the work that runs on the old query while the restart waits for
 * it.
 */
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { Logger } from "../logger.js";
import { withoutEffort } from "../session-effort.js";
import type { V2Session } from "./session.js";
import { afterSetupResponse } from "./setup.js";

/** The request that set the session up, whose options a restart starts with again. */
export type SetupParams = v2.NewSessionRequest | v2.ResumeSessionRequest | v2.ForkSessionRequest;

/** What the restarts need of the agent. */
export interface RestartHost {
  readonly logger: Logger;
  /** The active session `sessionId`. */
  active(sessionId: string): V2Session | undefined;
  /**
   * Starts a new query that resumes `sessionId`, with the options of `params`
   * and the current route. The new session is active once it resolves.
   */
  start(sessionId: string, params: SetupParams): Promise<V2Session>;
  /** `previous` could not start again: the session stops. */
  lost(sessionId: string, previous: V2Session, error: unknown): Promise<void>;
  send(notification: v2.UpdateSessionNotification): void;
}

/** A route restart of a busy session: waiting for its turn boundary, then running. */
type Reroute = { done: Promise<void>; started: boolean };

export class SessionRestarts {
  /** The setup request of each live session. */
  private readonly setups = new Map<string, SetupParams>();
  /** The sessions whose account may have changed: their next prompt at a turn boundary restarts them. */
  private readonly accountChanged = new Set<string>();
  /** The route restarts that wait for the session's turn boundary. Prompts do not wait for them. */
  private readonly reroutes = new Map<string, Reroute>();
  /** The restarts that run: from the new query's start to the old one's end. */
  private readonly swaps = new Map<string, Promise<void>>();
  /**
   * The model list refreshes that run (see {@link refreshModels}). Prompts and
   * other requests wait for them as for {@link swaps}.
   */
  private readonly refreshes = new Map<string, Promise<void>>();
  /**
   * The rewinds that run (see {@link rewinding}), each with the restart that
   * it makes. Prompts and other requests wait for them as for {@link swaps}.
   */
  private readonly rewinds = new Map<string, Promise<void>>();
  /** The session that each running restart replaces. */
  private readonly retiring = new Map<string, V2Session>();
  /** The sessions that `session/close` closes: a restart that runs does not track them again. */
  private readonly closingSessions = new Set<string>();
  /**
   * The sessions whose start read the route before a change that
   * {@link reroute} did not find them live for: they restart once their
   * setup answered ({@link setupAnswered}).
   */
  private readonly staleRoutes = new Set<string>();
  /**
   * The sessions whose setup response did not go out yet, from {@link track}
   * to {@link setupAnswered}: the client does not know them, so a model list
   * refresh sends them no update ({@link refreshModels}).
   */
  private readonly unanswered = new Set<string>();
  /** The prompts that wait for a restart, each with what rejects it. */
  private readonly held = new Map<string, Set<(error: unknown) => void>>();

  constructor(private readonly host: RestartHost) {}

  /**
   * The session started from `params`, or a resume of the active session
   * brought new ones. `staleRoute`: the start read the route before a route
   * change came.
   */
  track(sessionId: string, params: SetupParams, { staleRoute = false } = {}): void {
    if (this.isClosing(sessionId)) return;
    this.setups.set(sessionId, params);
    // A restart's start has no setup response. Only a restart starts a query,
    // so a model list refresh that runs does not count here.
    if (!this.swaps.has(sessionId)) this.unanswered.add(sessionId);
    // A restart's start: the change found the session it replaces live, and
    // its reroute runs again after this restart.
    if (staleRoute && !this.swaps.has(sessionId)) this.staleRoutes.add(sessionId);
  }

  /**
   * The setup response of `sessionId` goes out: a route restart that its
   * start missed runs from then, as for a live session (see {@link reroute}).
   * Not before: the restart's updates must not precede the response.
   */
  setupAnswered(sessionId: string): void {
    this.unanswered.delete(sessionId);
    if (!this.staleRoutes.delete(sessionId)) return;
    // The handler returns the response right after this call, and the SDK
    // writes it before a timer runs. Nothing else orders the two.
    setTimeout(() => {
      if (this.setups.has(sessionId)) void this.rerouteSession(sessionId);
    }, 0);
  }

  /**
   * A resume of the active session brought other additional directories:
   * restarts `session` with `params`. The caller waits for the restart before
   * reporting the new roots. Rejects, and leaves `session` active with the
   * directories it has, when the new query cannot start. Does nothing while
   * another restart or a model list refresh runs: the caller then finds the
   * directories unchanged.
   */
  async rootsChanged(sessionId: string, session: V2Session, params: SetupParams): Promise<void> {
    if (this.running(sessionId)) return;
    // A model list that comes during the resume waits for its response.
    this.unanswered.add(sessionId);
    await this.swap(sessionId, session, { keepOnFailure: true, params });
  }

  /**
   * The session is no longer active, such as when its query ended. A route
   * restart that is due does not run.
   */
  forget(sessionId: string): void {
    this.setups.delete(sessionId);
    this.accountChanged.delete(sessionId);
    this.staleRoutes.delete(sessionId);
    this.unanswered.delete(sessionId);
  }

  /**
   * The route changed: restarts every live session at its next turn
   * boundary. Resolves once each session that is at one now restarted, or
   * was closed or lost. Their restarts start in this call, so a prompt that
   * comes after it waits for them (`beforePrompt`). The busy sessions'
   * restarts are only due: a failure of one stops its session later
   * (`RestartHost.lost`).
   */
  async reroute(): Promise<void> {
    await Promise.all([...this.setups.keys()].map((sessionId) => this.rerouteSession(sessionId)));
  }

  /**
   * The route got another model list, and kept its env: each live session at
   * a turn boundary takes it in its running query (`refresh`), and its
   * prompts wait meanwhile ({@link refreshSession}). A busy session, one
   * whose restart or refresh runs, or one whose refresh fails restarts as for
   * a new route ({@link reroute}): the `config_option_update` of a refresh
   * must not land in a turn. A session whose setup response did not go out
   * yet restarts once it did ({@link setupAnswered}): the update must not
   * precede the response. Resolves once each session took the model list, or
   * once its restart ran or became due.
   */
  async refreshModels(refresh: (session: V2Session) => Promise<void>): Promise<void> {
    await Promise.all(
      [...this.setups.keys()].map((sessionId) => {
        if (this.unanswered.has(sessionId)) {
          this.staleRoutes.add(sessionId);
          return undefined;
        }
        const session = this.host.active(sessionId);
        return session && !this.running(sessionId) && session.atTurnBoundary(true)
          ? this.refreshSession(sessionId, session, refresh)
          : this.rerouteSession(sessionId);
      }),
    );
  }

  /**
   * Runs `refresh` on `session`, and holds its prompts and requests until it
   * is done (`beforePrompt`, `settled`). It is in {@link refreshes} from this
   * call on, before its first await, so a prompt that comes during its
   * requests to Claude Code waits. When it fails, the session restarts, and
   * the held prompts wait for that restart too.
   */
  private refreshSession(
    sessionId: string,
    session: V2Session,
    refresh: (session: V2Session) => Promise<void>,
  ): Promise<void> {
    const drop = () => {
      if (this.refreshes.get(sessionId) === run) this.refreshes.delete(sessionId);
    };
    const run: Promise<void> = refresh(session).then(drop, (error: unknown) => {
      drop();
      if (!this.setups.has(sessionId) || this.host.active(sessionId) !== session) return;
      const logger = this.host.logger;
      (logger.warn ?? logger.error).call(
        logger,
        `Session ${sessionId}: could not take the new model list; restarting the session`,
        error,
      );
      // In the same call as `drop`: at the turn boundary, the restart is in
      // `swaps` when this returns, before a held prompt goes on.
      return this.rerouteSession(sessionId);
    });
    this.refreshes.set(sessionId, run);
    return run;
  }

  /**
   * Runs `rewind`, a `session/rewind` of `sessionId`, after the restart, the
   * model list refresh or the rewind that runs. The session's prompts and
   * requests wait for it from this call on (`beforePrompt`, `settled`), so
   * none of them comes between its cancel and its `session_rewound`.
   */
  rewinding<T>(sessionId: string, rewind: () => Promise<T>): Promise<T> {
    const before = this.running(sessionId);
    const result = (async () => {
      await before?.catch(() => {});
      return rewind();
    })();
    const run: Promise<void> = result
      .catch(() => {})
      .then(() => {
        if (this.rewinds.get(sessionId) === run) this.rewinds.delete(sessionId);
      });
    this.rewinds.set(sessionId, run);
    return result;
  }

  /**
   * Restarts `session` for the rewind that runs: its new query resumes at
   * the rewind point. Rejects, and leaves `session` active, when the new
   * query cannot start or the session closed.
   */
  async restart(sessionId: string, session: V2Session): Promise<void> {
    if (!this.setups.has(sessionId)) {
      throw RequestError.internalError({ sessionId }, `Session ${sessionId} closed`);
    }
    await this.swap(sessionId, session, { keepOnFailure: true, endsAgents: true });
  }

  /** The session's account may have changed: its next prompt at a turn boundary restarts it. */
  accountMayHaveChanged(sessionId: string): void {
    if (this.setups.has(sessionId)) this.accountChanged.add(sessionId);
  }

  /**
   * What a prompt of `sessionId` waits for before it goes to the session: a
   * rewind, a restart or a model list refresh that runs, or an account
   * restart that is due. `undefined` when none is: the prompt goes on in the same call, so
   * prompts keep their order. A route restart that waits for a turn boundary
   * does not hold it: the prompt goes to the current query.
   */
  beforePrompt(sessionId: string): Promise<void> | undefined {
    const running = this.running(sessionId);
    if (running) return this.hold(sessionId, running);
    const session = this.host.active(sessionId);
    if (this.accountChanged.has(sessionId) && session?.atTurnBoundary(true)) {
      return this.hold(sessionId, this.swap(sessionId, session, { keepOnFailure: true }));
    }
    return undefined;
  }

  /**
   * Whether a restart runs: its new query starts MCP OAuth once it took
   * over, so the setup response of the session it replaces need not. A model
   * list refresh starts no query, so it does not count.
   */
  restarting(sessionId: string): boolean {
    return this.swaps.has(sessionId);
  }

  /** Index updates follow the retiring query until its fields are handed over. */
  indexSession(sessionId: string): V2Session | undefined {
    return this.retiring.get(sessionId) ?? this.host.active(sessionId);
  }

  /** What a request other than a prompt waits for: a rewind, a restart or a model list refresh that runs. */
  settled(sessionId: string): Promise<void> | undefined {
    return this.running(sessionId)?.catch(() => {});
  }

  /**
   * The rewind, the restart or the model list refresh of `sessionId` that
   * runs. One runs at a time, but for the restart of a rewind, which the
   * rewind covers.
   */
  private running(sessionId: string): Promise<void> | undefined {
    return (
      this.rewinds.get(sessionId) ?? this.swaps.get(sessionId) ?? this.refreshes.get(sessionId)
    );
  }

  /**
   * `session/cancel`: the prompts that wait for a restart fail with -32800,
   * and work that runs on the query that a restart replaces stops too (the
   * restart waits for it).
   */
  cancelled(sessionId: string): void {
    this.release(sessionId, RequestError.requestCancelled());
    const retiring = this.retiring.get(sessionId);
    // Until the new query started, the old one is the active session, which the cancel stops.
    if (retiring && retiring !== this.host.active(sessionId)) void retiring.cancel();
  }

  /**
   * `session/close`: the prompts that wait fail with -32800, and a route
   * restart that waits for a turn boundary is dropped (the closed session
   * reaches none). Resolves once a restart that runs is done, so the close
   * ends the session that it started, and once a model list refresh that
   * runs is done, so its `config_option_update` does not follow the close.
   */
  async closing(sessionId: string): Promise<void> {
    this.closingSessions.add(sessionId);
    this.forget(sessionId);
    this.release(sessionId, RequestError.requestCancelled());
    // The close stops the old query's work too, which the restart waits for.
    await this.retiring.get(sessionId)?.close();
    await this.running(sessionId)?.catch(() => {});
  }

  isClosing(sessionId: string): boolean {
    return this.closingSessions.has(sessionId);
  }

  /** `session/close` closed the session. */
  closed(sessionId: string): void {
    this.closingSessions.delete(sessionId);
    this.forget(sessionId);
  }

  /**
   * Waits for the restarts that run, so no new query starts after the agent's
   * sessions closed, and for the model list refreshes that run.
   */
  async dispose(): Promise<void> {
    for (const sessionId of [...this.setups.keys(), ...this.retiring.keys()]) {
      this.closingSessions.add(sessionId);
      this.forget(sessionId);
      this.release(sessionId, RequestError.requestCancelled());
    }
    await Promise.all([...this.retiring.values()].map((session) => session.close()));
    await Promise.all(
      [...this.swaps.values(), ...this.refreshes.values()].map((run) => run.catch(() => {})),
    );
  }

  /**
   * Restarts the session for a new route. At a turn boundary, with no restart
   * that runs, the restart starts in this call, and the result resolves once
   * it is done. Otherwise it is due at the next turn boundary, and the result
   * resolves at once.
   */
  private async rerouteSession(sessionId: string): Promise<void> {
    const failed = (error: unknown) => {
      this.host.logger.error(`Session ${sessionId}: could not restart for the new route`, error);
    };
    const session = this.host.active(sessionId);
    if (session && !this.running(sessionId) && session.atTurnBoundary(true)) {
      // A restart due at the boundary that came has not resumed yet: this
      // one runs in its place.
      this.reroutes.delete(sessionId);
      await this.swap(sessionId, session, { keepOnFailure: false }).catch(failed);
      return;
    }
    const waiting = this.reroutes.get(sessionId);
    // One that waits starts under the route in force when it runs. One that
    // started may have read the route before this change: it runs again.
    if (waiting && !waiting.started) return;
    const reroute: Reroute = { done: Promise.resolve(), started: false };
    const current = () => this.reroutes.get(sessionId) === reroute;
    reroute.done = (async () => {
      await waiting?.done;
      let session: V2Session | undefined;
      for (;;) {
        // After an account restart or a model list refresh that runs, on the
        // session it leaves.
        await this.running(sessionId)?.catch(() => {});
        session = this.host.active(sessionId);
        if (!current() || !session) return;
        // `false` once the session closed.
        if (!(await session.turnBoundary(true)) || !current()) return;
        // A restart can start at the boundary too, and a prompt that it held
        // can end the boundary again before this resumes: wait again then.
        if (
          !this.running(sessionId) &&
          this.host.active(sessionId) === session &&
          session.atTurnBoundary(true)
        ) {
          break;
        }
      }
      if (!this.setups.has(sessionId)) return;
      reroute.started = true;
      await this.swap(sessionId, session, { keepOnFailure: false });
    })()
      .catch(failed)
      .finally(() => {
        if (current()) this.reroutes.delete(sessionId);
      });
    this.reroutes.set(sessionId, reroute);
  }

  /**
   * Starts the new query, then ends the old one and sets the client's choices
   * on the new one. With `keepOnFailure`, a failed start rejects and leaves
   * `previous` active. Otherwise the session is lost. With `endsAgents`, the
   * old query ends while subagents run on it, which ends them as cancelled,
   * and the restart waits for its Claude Code process to exit. `params` is
   * the setup request that the new query starts from, by default the one that
   * the session has.
   */
  private swap(
    sessionId: string,
    previous: V2Session,
    {
      keepOnFailure,
      endsAgents = false,
      params = this.setups.get(sessionId),
    }: { keepOnFailure: boolean; endsAgents?: boolean; params?: SetupParams },
  ): Promise<void> {
    const run = (async () => {
      if (!params) return;
      this.host.logger.log(`Restarting the query of session ${sessionId}`);
      let session: V2Session;
      try {
        // The client's effort pin is restored below instead.
        session = await this.host.start(sessionId, withoutEffort(params));
      } catch (error) {
        if (keepOnFailure) throw error;
        this.host.logger.error(`Session ${sessionId}: could not start again`, error);
        await this.host.lost(sessionId, previous, error);
        return;
      }
      // The new query read the account in force.
      this.accountChanged.delete(sessionId);
      session.reports.restartedFrom(previous.reports);
      // Before its connect below: Remote Control that the user turned off stays off.
      session.remoteControlRestartedFrom(previous);
      // Work that started on the old query while the new one started, such
      // as a turn that Claude Code started on its own, ends first. New
      // prompts wait for this restart meanwhile (`beforePrompt`).
      await previous.turnBoundary(!endsAgents);
      await previous.retire(endsAgents);
      this.retiring.delete(sessionId);
      session.indexRestartedFrom(previous);
      // A close during the restart closes the new session next.
      if (this.isClosing(sessionId)) return;
      await session.config.restoreFrom(previous.config);
      this.host.send({
        sessionId,
        update: { sessionUpdate: "config_option_update", configOptions: session.config.options() },
      });
      // Closing the old query ended its Remote Control. Connect before the
      // prompts that wait for this restart: the timer in `afterSetupResponse`
      // runs after they push theirs and would find the session busy. Its own
      // call then finds the request used up.
      session.connectRemoteControlAtStartup();
      // Closing the old query withdrew its MCP OAuth runs. The servers of a
      // resume that came during the restart are tracked by now.
      afterSetupResponse(session, this.setups.get(sessionId) ?? params);
    })().finally(() => {
      if (this.swaps.get(sessionId) === run) this.swaps.delete(sessionId);
      if (this.retiring.get(sessionId) === previous) this.retiring.delete(sessionId);
    });
    this.retiring.set(sessionId, previous);
    this.swaps.set(sessionId, run);
    return run;
  }

  /** Waits for `work`, unless a cancel or close of the session comes first. */
  private hold(sessionId: string, work: Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      let holds = this.held.get(sessionId);
      if (!holds) this.held.set(sessionId, (holds = new Set()));
      const settle = (error?: unknown) => {
        if (!holds.delete(settle)) return;
        if (holds.size === 0 && this.held.get(sessionId) === holds) this.held.delete(sessionId);
        if (error === undefined) resolve();
        else reject(error);
      };
      holds.add(settle);
      work.then(
        () => settle(),
        (error: unknown) => settle(error ?? new Error("The restart failed")),
      );
    });
  }

  private release(sessionId: string, error: unknown): void {
    const holds = this.held.get(sessionId);
    this.held.delete(sessionId);
    for (const settle of [...(holds ?? [])]) settle(error);
  }
}
