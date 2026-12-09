/** The ACP v2 lifecycle around the shared AIR session index. */
import { deleteSession } from "@anthropic-ai/claude-agent-sdk";
import type * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { Logger } from "../logger.js";
import type { RetitledSession } from "../session-index/rename.js";
import { archiveSession } from "../session-index/archive.js";
import { SessionIndexConnection } from "../session-index/connection.js";
import { isSessionId } from "../paths.js";
import { visibleTitle } from "../session-index/archive-title.js";
import type { ListChanges } from "../session-index/list-subscriptions.js";
import {
  deleteSessionIfStored,
  SESSION_ARCHIVE_METHOD,
  SESSION_RENAME_METHOD,
  SESSION_UNARCHIVE_METHOD,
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

export class V2SessionIndex extends SessionIndexConnection {
  constructor(private readonly host: IndexHost) {
    super({
      liveSessionState: (sessionId) => host.liveSessionState(sessionId),
      loaded: (id) => host.loaded(id),
      retained: (id) => host.retained(id),
      isUnwritten: (id) => host.isUnwritten(id),
      send: (notification) => host.send(notification),
      notifyListChanges: (changes) => host.notify(changes),
      logError: (message, error) => host.logger.error(`[session-index] ${message}:`, error),
    });
  }

  clientTitle(title: string): string {
    return this.sessionIndexService ? visibleTitle(title) : title;
  }

  /** Deletes stored history after the agent closed the session. Missing sessions succeed on v2. */
  async delete(sessionId: string, cwd?: string): Promise<void> {
    if (!isSessionId(sessionId)) return;
    if (this.sessionIndexService) {
      await this.sessionIndexService.delete(sessionId, true);
      return;
    }
    await this.writer().exclusive(sessionId, () =>
      deleteSessionIfStored(sessionId, (id) =>
        deleteSession(id, cwd === undefined ? undefined : { dir: cwd }),
      ),
    );
  }

  async rename(params: RenameSessionRequest): Promise<Record<string, never>> {
    this.requireService(SESSION_RENAME_METHOD);
    await this.host.setTitle(params);
    return {};
  }

  override async unarchive(params: SessionIdRequest): Promise<Record<string, never>> {
    this.requireService(SESSION_UNARCHIVE_METHOD);
    this.host.assertRoot(params.sessionId, "unarchive");
    await this.host.settled(params.sessionId);
    return super.unarchive(params);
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
    await this.reportArchived(sessionId, true, loaded);
    return {};
  }
}
