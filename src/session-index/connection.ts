/** The session index, subscriptions and live-row state of one ACP connection. */
import {
  RequestError,
  type ListSessionsRequest,
  type ListSessionsResponse,
} from "@agentclientprotocol/sdk/unstable";
import {
  AIR_SESSION_INDEX_CAPABILITY,
  AIR_SESSION_ARCHIVE_CAPABILITY,
  AIR_SESSION_RENAME_CAPABILITY,
  AIR_SESSION_LIST_SUBSCRIBE_CAPABILITY,
  AIR_SESSION_WORKTREES_CAPABILITY,
  AIR_SESSION_BATCH_GET_CAPABILITY,
  AIR_SESSION_TRANSCRIPT_TEXT_CAPABILITY,
  clientSupportsAirCapability,
  withAirMeta,
  isAirClient,
} from "../air-extension.js";
import { retitleSession, type RetitledSession } from "./rename.js";
import type { OwnSessionState } from "./activity.js";
import {
  SESSION_BATCH_GET_METHOD,
  SESSION_ARCHIVE_METHOD,
  SessionIndexService,
  SESSION_UNARCHIVE_METHOD,
  archiveTo,
  type SessionIdRequest,
  type SessionIndexDeps,
  type BatchGetSessionsRequest,
  type BatchGetSessionsResponse,
} from "./service.js";
import {
  LIST_SUBSCRIBE_METHOD,
  LIST_UNSUBSCRIBE_METHOD,
  type ListSubscribeRequest,
  type ListSubscribeResponse,
  type ListUnsubscribeRequest,
} from "./list-subscriptions.js";

export type IndexConnectionDeps = Pick<SessionIndexDeps, "logError" | "notifyListChanges"> & {
  /** Reads the v1/v2 session; ownSessionState adds failures recorded by this connection. */
  liveSessionState(sessionId: string): OwnSessionState | undefined;
  loaded(sessionId: string): RetitledSession | undefined;
  interrupt(sessionId: string): Promise<void>;
  close(sessionId: string): Promise<unknown>;
  isUnwritten(sessionId: string): boolean;
  retained(sessionId: string): boolean;
  send(notification: {
    sessionId: string;
    update: { sessionUpdate: "session_info_update"; _meta: Record<string, unknown> };
  }): Promise<void> | void;
};
type EmptyResponse = Record<string, never>;

export class SessionIndexConnection {
  /** The service negotiated through the sessionIndex capability. */
  sessionIndexService?: SessionIndexService;
  /** Created lazily for mutations without the sessionIndex capability. */
  private fallbackService?: SessionIndexService;
  private clientAdvertisedTranscriptText = false;
  private readonly failedQueries = new Map<string, number>();

  constructor(private readonly deps: IndexConnectionDeps) {}

  initialize(capabilities: unknown): void {
    this.clientAdvertisedTranscriptText = clientSupportsAirCapability(
      capabilities,
      AIR_SESSION_TRANSCRIPT_TEXT_CAPABILITY,
    );
    this.sessionIndexService?.dispose();
    this.sessionIndexService = undefined;
    if (
      isAirClient(capabilities) &&
      clientSupportsAirCapability(capabilities, AIR_SESSION_INDEX_CAPABILITY)
    ) {
      this.sessionIndexService = new SessionIndexService({
        logError: this.deps.logError,
        notifyListChanges: this.deps.notifyListChanges,
        ownSessionState: (sessionId) => this.ownSessionState(sessionId),
      });
    }
  }

  capabilities(): string[] {
    return this.sessionIndexService
      ? [
          AIR_SESSION_INDEX_CAPABILITY,
          AIR_SESSION_BATCH_GET_CAPABILITY,
          ...(this.clientAdvertisedTranscriptText ? [AIR_SESSION_TRANSCRIPT_TEXT_CAPABILITY] : []),
          AIR_SESSION_ARCHIVE_CAPABILITY,
          AIR_SESSION_RENAME_CAPABILITY,
          AIR_SESSION_LIST_SUBSCRIBE_CAPABILITY,
          AIR_SESSION_WORKTREES_CAPABILITY,
        ]
      : [];
  }

  dispose(): void {
    this.sessionIndexService?.dispose();
    this.fallbackService?.dispose();
  }

  /** The index writer, also for clients that did not declare sessionIndex. */
  writer(): SessionIndexService {
    return (
      this.sessionIndexService ??
      (this.fallbackService ??= new SessionIndexService({ logError: this.deps.logError }))
    );
  }

  /** `_session/archive`. Idempotent; the session need not be loaded. A loaded
   *  session is interrupted and retitled through its CLI. A retained session
   *  (on v2 also one whose query exited) is then closed and its stored titles
   *  aligned again. Otherwise only the stored transcripts are retitled. */
  async archive({ sessionId }: SessionIdRequest): Promise<EmptyResponse> {
    const index = this.requireService(SESSION_ARCHIVE_METHOD);
    const retained = this.deps.retained(sessionId);
    if (this.deps.loaded(sessionId)) await this.deps.interrupt(sessionId);
    await retitleSession(
      index,
      sessionId,
      archiveTo(true),
      undefined,
      this.deps.loaded(sessionId),
      {
        mayBeUnwritten: this.deps.isUnwritten(sessionId),
        sidecar: "existing",
      },
    );
    if (retained) {
      await this.deps.close(sessionId);
      // The closing CLI may flush its older agent name. Align the stored copies
      // again after close, as a best effort once its live title was archived.
      try {
        await index.retitle(sessionId, archiveTo(true), {
          mayBeUnwritten: true,
          sidecar: "existing",
        });
      } catch (error) {
        this.deps.logError(`archiving ${sessionId} after its close failed`, error);
      }
    }
    await this.reportArchived(sessionId, true, retained);
    return {};
  }

  /** `_session/unarchive`. Idempotent; it does not load the session. */
  async unarchive({ sessionId }: SessionIdRequest): Promise<EmptyResponse> {
    const service = this.requireService(SESSION_UNARCHIVE_METHOD);
    await retitleSession(
      service,
      sessionId,
      archiveTo(false),
      undefined,
      this.deps.loaded(sessionId),
      {
        mayBeUnwritten: this.deps.isUnwritten(sessionId),
        sidecar: "existing",
      },
    );
    await this.reportArchived(sessionId, false, this.deps.retained(sessionId));
    return {};
  }

  /** Reports archive state for a session retained on this connection, also after close. */
  protected async reportArchived(
    sessionId: string,
    archived: boolean,
    retained: boolean,
  ): Promise<void> {
    if (!retained) return;
    await this.deps.send({
      sessionId,
      update: {
        sessionUpdate: "session_info_update",
        _meta: withAirMeta(undefined, "archived", archived),
      },
    });
  }

  batchGet(
    params: BatchGetSessionsRequest,
    signal?: AbortSignal,
  ): Promise<BatchGetSessionsResponse> {
    const service = this.requireService(SESSION_BATCH_GET_METHOD);
    if (params.transcriptText && !this.clientAdvertisedTranscriptText) {
      throw RequestError.invalidParams(
        undefined,
        "Declare sessionTranscriptText in initialize first",
      );
    }
    return service.batchGet(params, (id) => this.ownSessionState(id), signal);
  }

  /** The query of a session that ran here failed (not a cancel): its row
   *  shows `error` until its transcript changes. */
  onQueryFailed(sessionId: string): void {
    this.failedQueries.set(sessionId, Date.now());
    if (this.failedQueries.size > 1024) {
      this.failedQueries.delete(this.failedQueries.keys().next().value as string);
    }
    this.sessionIndexService?.ownSessionChanged(sessionId);
  }

  /** A turn of a session started here: an earlier failed query of it no
   *  longer counts. */
  onTurnStarted(sessionId: string): void {
    this.failedQueries.delete(sessionId);
  }

  onTeardown(sessionId: string): void {
    // Its row now shows what the registry and the transcript tell.
    this.sessionIndexService?.ownSessionChanged(sessionId);
  }

  /** A session this connection runs changed its state, turn end or cost:
   *  the list subscriptions send it at once. */
  onOwnSessionChanged(sessionId: string): void {
    this.sessionIndexService?.ownSessionChanged(sessionId);
  }

  /**
   * Runs `fork`, the handler of a `session/fork` request of `sourceId`. The
   * session list holds back the forks of the source until the response is
   * out. The client then knows a fork from the response before a list shows
   * it.
   */
  async forking<T>(sourceId: string, fork: () => Promise<T>): Promise<T> {
    // The forks of this connection: the request handler reads the service
    // once, so a later `initialize` does not split the start and the answer.
    const service = this.sessionIndexService;
    service?.forkStarted(sourceId);
    try {
      return await fork();
    } finally {
      // The SDK writes the response in the microtasks after the handler
      // resolves, so a `setTimeout(0)` callback runs after it.
      setTimeout(() => service?.forkAnswered(sourceId), 0);
    }
  }

  /** The `session/fork` of `sourceId` copied the transcript into `forkId`. */
  onForkCreated(sourceId: string, forkId: string): void {
    this.sessionIndexService?.forkCreated(sourceId, forkId);
  }

  /** `_session/list/subscribe`. */
  subscribeList(params: ListSubscribeRequest): Promise<ListSubscribeResponse> {
    return this.requireService(LIST_SUBSCRIBE_METHOD).subscribeList(params.cwd);
  }

  /** `_session/list/unsubscribe`. Idempotent. */
  unsubscribeList(params: ListUnsubscribeRequest): EmptyResponse {
    this.requireService(LIST_UNSUBSCRIBE_METHOD).unsubscribeList(params.subscriptionId);
    return {};
  }

  /** `session/list` of a `sessionIndex` client; undefined for another one. */
  list(params: ListSessionsRequest): Promise<ListSessionsResponse> | undefined {
    return this.sessionIndexService?.list(params, (sessionId) => this.ownSessionState(sessionId));
  }

  protected requireService(method: string): SessionIndexService {
    if (!this.sessionIndexService) throw RequestError.methodNotFound(method);
    return this.sessionIndexService;
  }

  /** The live session state plus any query failure recorded on this connection. */
  protected ownSessionState(sessionId: string): OwnSessionState | undefined {
    const own = this.deps.liveSessionState(sessionId);
    if (own)
      return { ...own, lastTurnFailed: own.lastTurnFailed || this.failedQueries.has(sessionId) };
    const failedAt = this.failedQueries.get(sessionId);
    return failedAt === undefined ? undefined : { queryFailedAt: failedAt };
  }
}
