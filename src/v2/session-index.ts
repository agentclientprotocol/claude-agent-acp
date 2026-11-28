/** The ACP v2 lifecycle around the shared AIR session index. */
import { SessionBatchGetConnection } from "../session-index/batch-get.js";
import type { BatchGetSessionsRequest } from "../session-index/service.js";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { Logger } from "../logger.js";
import { withAirMeta } from "../air-extension.js";
import type { RetitledSession } from "../session-index/rename.js";
import { archiveSession } from "../session-index/archive.js";
import { retitleSession } from "../session-index/rename.js";
import { SharedSessionIndexConnection } from "../session-index/connection.js";
import { visibleTitle } from "../session-index/archive-title.js";
import type { ListChanges } from "../session-index/list-subscriptions.js";
import {
  archiveTo,
  SESSION_ARCHIVE_METHOD,
  SESSION_UNARCHIVE_METHOD,
  SESSION_RENAME_METHOD,
  type RenameSessionRequest,
  type SessionIdRequest,
} from "../session-index/service.js";
import type { OwnSessionState } from "../session-index/activity.js";

type IndexHost = {
  liveSessionState(sessionId: string): OwnSessionState | undefined;
  loaded(sessionId: string): RetitledSession | undefined;
  settled(sessionId: string): Promise<void>;
  close(sessionId: string): Promise<unknown>;
  setTitle(params: RenameSessionRequest): Promise<unknown>;
  send(notification: v2.UpdateSessionNotification): void;
  notify(changes: ListChanges): Promise<void>;
  logger: Logger;
  assertRoot(sessionId: string, method: string): void;
  retained(sessionId: string): boolean;
  interrupt(sessionId: string): Promise<void>;
  isUnwritten(sessionId: string): boolean;
};

export class V2SessionIndex extends SharedSessionIndexConnection {
  private readonly batches = new SessionBatchGetConnection(
    () => this.service,
    (id) => this.ownSessionState(id),
  );

  initialize(capabilities: unknown): void {
    super.initialize(capabilities);
    this.batches.negotiate(capabilities);
  }

  capabilities(): string[] {
    return super.capabilities(...this.batches.capabilities());
  }

  batchGet(params: BatchGetSessionsRequest, signal?: AbortSignal) {
    return this.batches.batchGet(params, signal);
  }

  constructor(private readonly host: IndexHost) {
    super({
      liveSessionState: (sessionId) => host.liveSessionState(sessionId),
      notifyListChanges: (changes) => host.notify(changes),
      logError: (message, error) => host.logger.error(`[session-index] ${message}:`, error),
    });
  }

  clientTitle(title: string): string {
    return this.service ? visibleTitle(title) : title;
  }

  async rename(params: RenameSessionRequest): Promise<Record<string, never>> {
    this.requireService(SESSION_RENAME_METHOD);
    await this.host.setTitle(params);
    return {};
  }

  async archive({ sessionId }: SessionIdRequest): Promise<Record<string, never>> {
    const service = this.requireService(SESSION_ARCHIVE_METHOD);
    this.host.assertRoot(sessionId, "archive");
    await this.host.settled(sessionId);
    const loaded = await archiveSession(service, sessionId, {
      loaded: () => this.host.loaded(sessionId),
      retained: () => this.host.retained(sessionId),
      isUnwritten: () => this.host.isUnwritten(sessionId),
      interrupt: () => this.host.interrupt(sessionId),
      close: () => this.host.close(sessionId),
      logError: (message, error) => this.host.logger.error(`[session-index] ${message}:`, error),
    });
    this.reportArchived(sessionId, true, loaded);
    return {};
  }

  async unarchive({ sessionId }: SessionIdRequest): Promise<Record<string, never>> {
    const service = this.requireService(SESSION_UNARCHIVE_METHOD);
    this.host.assertRoot(sessionId, "unarchive");
    await this.host.settled(sessionId);
    const loaded = this.host.loaded(sessionId);
    await retitleSession(service, sessionId, archiveTo(false), undefined, loaded, {
      mayBeUnwritten: this.host.isUnwritten(sessionId),
      sidecar: "existing",
    });
    this.reportArchived(sessionId, false, this.host.retained(sessionId));
    return {};
  }

  private reportArchived(sessionId: string, archived: boolean, loaded: boolean): void {
    if (!loaded) return;
    this.host.send({
      sessionId,
      update: {
        sessionUpdate: "session_info_update",
        _meta: withAirMeta(undefined, "archived", archived),
      },
    });
  }
}
