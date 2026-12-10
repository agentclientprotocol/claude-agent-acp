/** The ACP v2 lifecycle around the shared AIR session index. */
import { deleteSession } from "@anthropic-ai/claude-agent-sdk";
import { SessionIndexConnection, type IndexConnectionDeps } from "../session-index/connection.js";
import { isSessionId } from "../paths.js";
import { visibleTitle } from "../session-index/archive-title.js";
import {
  deleteSessionIfStored,
  SESSION_ARCHIVE_METHOD,
  SESSION_RENAME_METHOD,
  SESSION_UNARCHIVE_METHOD,
  type RenameSessionRequest,
  type SessionIdRequest,
} from "../session-index/service.js";

type IndexHost = IndexConnectionDeps & {
  settled(sessionId: string): Promise<void>;
  setTitle(params: RenameSessionRequest): Promise<unknown>;
  assertRoot(sessionId: string, method: string): void;
};

export class V2SessionIndex extends SessionIndexConnection {
  constructor(private readonly host: IndexHost) {
    super(host);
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

  override async archive(params: SessionIdRequest): Promise<Record<string, never>> {
    this.requireService(SESSION_ARCHIVE_METHOD);
    this.host.assertRoot(params.sessionId, "archive");
    await this.host.settled(params.sessionId);
    return super.archive(params);
  }
}
