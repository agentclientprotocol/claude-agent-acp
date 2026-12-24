/**
 * AI-generated session titles.
 *
 * Claude Code titles a new SDK session itself: when it reads the first prompt,
 * it asks a small model for a title and stores it in the transcript as an
 * `ai-title` entry, a few seconds in. It sends no message when it does. This
 * module asks for the title with the `generate_session_title` control request,
 * which returns the stored title or waits for the one being generated, and
 * publishes it over ACP as a `session_info_update`. Where the CLI does not
 * title the session itself (a resumed session, or one with
 * `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` or
 * `CLAUDE_CODE_DISABLE_TERMINAL_TITLE` set), the same request generates it.
 *
 * {@link SessionTitles} holds the per-session state and is owned by the
 * session, in the v1 core (`v1/acp-agent.ts`) and the v2 core
 * (`v2/session.ts`). Each drives it from the same places:
 * {@link SessionTitles.onPrompt} and {@link SessionTitles.onAssistantText} to
 * collect text, {@link SessionTitles.onPromptQueued} once a prompt is sent to
 * the CLI, {@link SessionTitles.onTurnEnd} at `session_state_changed: idle`,
 * {@link SessionTitles.onCliTitleChanged} at `session_title_changed`, and, in
 * v1, {@link SessionTitles.reset} on `conversation_reset`.
 *
 * A forked session starts with the custom title that the fork wrote,
 * `"<source title> (fork)"`, so every fork of a session would share its
 * title, and the CLI generates none over a custom title. That inherited
 * title is published until the fork has its own: one generated from the
 * fork's own prompts, which `rename_session` stores in its place.
 */

import type {
  ContentBlock,
  PromptRequest,
  SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import {
  getSessionInfo,
  type Query,
  type SDKMessage,
  type SDKSessionInfo,
} from "@anthropic-ai/claude-agent-sdk";
import { findTranscript } from "./resumed-session.js";
import { ExplicitTitle } from "./session-index/explicit-title.js";
import { readForkTitle } from "./session-index/transcript-scan.js";

/** What titles read of their session. */
export interface TitledSession {
  readonly query: Query;
  readonly queryClosed?: boolean;
  /** Whether a cancel stopped the session's work: no title is generated then. */
  readonly cancelled?: boolean;
  readonly cwd: string;
}

/** What titles need of the core that serves the session (`ClaudeAcpAgent` in v1). */
export interface TitleOwner {
  readonly client: { sessionUpdate(notification: SessionNotification): Promise<void> };
  readonly logger: { error: (...args: any[]) => void };
  /** The live sessions by id: a session replaced or closed meanwhile adopts no title. */
  readonly sessions: Readonly<Record<string, TitledSession | undefined>>;
  /** The title as the client shows it, such as with an archive prefix removed. */
  clientTitle?(title: string): string;
}

const MAX_TITLE_LENGTH = 256;

/** How much session text the title is generated from. The CLI caps its own
 *  title input at the same 1000 trailing characters. */
const MAX_TITLE_CONTEXT_LENGTH = 1000;

/** Below this the generator returns null without calling the model, so there is
 *  nothing to gain by asking yet. */
const MIN_TITLE_CONTEXT_LENGTH = 10;

/** `generateSessionTitle` is present on the SDK's runtime `Query` class but is
 *  not declared in `sdk.d.ts` (0.3.220), so it is reached through this optional
 *  shape rather than the published interface. So is `renameSession`, which
 *  stores a title with `rename_session`. */
type TitleCapableQuery = Query & {
  generateSessionTitle?: (
    description: string,
    options?: { persist?: boolean },
  ) => Promise<string | null>;
  renameSession?: (title: string, sessionId?: string) => Promise<void>;
};

/** A title already stored for the session, published when generation is
 *  unavailable or yields nothing. */
type TitleFallback = { title: string; lastModified: number };

/** How much of a long text {@link sanitizeTitle} reads first. Collapsed, it
 *  is longer than a title unless it is mostly whitespace. */
const TITLE_SCAN_LENGTH = 4096;

export function sanitizeTitle(text: string): string {
  if (text.length > TITLE_SCAN_LENGTH) {
    // A stored summary can be a whole first prompt of megabytes. The title
    // depends only on the start of the text: collapsing the whitespace of a
    // prefix gives a prefix of the collapsed text. Two more characters than a
    // title hold at least one that is not a space (spaces are collapsed), so
    // the full text is longer than a title and gets the same cut.
    const head = text.slice(0, TITLE_SCAN_LENGTH).replace(/\s+/g, " ").trimStart();
    if (head.length >= MAX_TITLE_LENGTH + 2) {
      return head.slice(0, MAX_TITLE_LENGTH - 1) + "…";
    }
  }
  // Replace newlines and collapse whitespace
  const sanitized = text
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (sanitized.length <= MAX_TITLE_LENGTH) {
    return sanitized;
  }
  return sanitized.slice(0, MAX_TITLE_LENGTH - 1) + "…";
}

/** Rolling text a title is generated from: `previous` plus `text`, keeping only
 *  the trailing {@link MAX_TITLE_CONTEXT_LENGTH} characters. */
export function appendTitleContext(previous: string | undefined, text: string): string {
  const next = (previous ?? "") + text;
  return next.length > MAX_TITLE_CONTEXT_LENGTH ? next.slice(-MAX_TITLE_CONTEXT_LENGTH) : next;
}

/** The text chunks of a prompt, one per line. */
function promptText(prompt: PromptRequest["prompt"]): string {
  return prompt.flatMap((chunk) => (chunk.type === "text" ? [chunk.text] : [])).join("\n");
}

/** The name in Claude Code's `system/session_title_changed` frame, which the
 *  SDK's types (0.3.337) leave out; undefined for any other message. */
export function titleChangedTo(message: SDKMessage): string | undefined {
  const frame = message as { subtype?: unknown; title?: string };
  return frame.subtype === "session_title_changed" ? frame.title : undefined;
}

/** Whether this SDK still offers on-demand title generation. */
function supportsTitleGeneration(query: Query): boolean {
  return typeof (query as TitleCapableQuery).generateSessionTitle === "function";
}

/** One session's title: the text a generated title is derived from, whether a
 *  title has been settled on, and the last one published. Created with the
 *  session and reachable as `session.titles`. */
export class SessionTitles {
  /** Last title pushed to the client via `session_info_update`, so an unchanged
   *  title is never re-notified. Undefined until the first push. */
  private lastTitle?: string;

  /** Rolling tail of this session's own user + assistant text, capped at
   *  {@link MAX_TITLE_CONTEXT_LENGTH}. Dropped once a title exists. */
  private context?: string;

  /** Set once this session has a title or has asked for one. A title is
   *  generated at most once per session: the SDK reports a generated title in
   *  the same field as a user `/rename`, so re-titling could silently overwrite
   *  one. Released by {@link reset}, and when generation yields nothing. */
  private settled = false;

  /** Whether {@link onPromptQueued} asked for a title from the latest prompt.
   *  A turn end then does not ask again: like the CLI, a prompt that yields
   *  no title gets one try, and the next prompt tries again. */
  private askedAtPrompt = false;

  /** The title a client set, which no generated title replaces. */
  private readonly explicit = new ExplicitTitle();

  /** The title last stored through {@link setExplicitTitle}, as stored
   *  (with the archive prefix of an archived session): the title the CLI
   *  holds. */
  private persistedTitle?: string;

  /** The title the session's fork wrote (see {@link readForkTitle}), once
   *  read; undefined for a session that is no fork. The record never
   *  changes, so it is read once. */
  private forkTitle?: Promise<string | undefined>;

  /** Client title changes in flight, and the title state before the first. */
  private explicitChanges = 0;
  private beforeExplicit?: { settled: boolean; context: string | undefined };

  get storedTitle(): string | undefined {
    return this.persistedTitle;
  }

  /** The title last published, as the client shows it. */
  get shownTitle(): string | undefined {
    return this.lastTitle;
  }

  /** The Claude Code conversation id behind the active query. Starts as
   *  `sessionId` and moves to `new_conversation_id` on `conversation_reset`,
   *  while ACP updates keep going to the public `sessionId`. */
  private claudeSessionId: string;

  /** The Claude Code conversation id of the active transcript. */
  get conversationId(): string {
    return this.claudeSessionId;
  }

  constructor(
    private readonly agent: TitleOwner,
    private readonly sessionId: string,
  ) {
    this.claudeSessionId = sessionId;
  }

  /** Collect a prompt's own text for the title, skipping openers not worth
   *  titling after. No-op once the title is settled. */
  onPrompt(prompt: PromptRequest["prompt"]): void {
    if (this.settled) {
      return;
    }
    this.context = appendTitleContext(this.context, `\n${promptText(prompt)}\n`);
  }

  /** Ask for the title as soon as a prompt is sent to the CLI, instead of
   *  waiting for `idle`: `idle` comes only after the whole turn and its
   *  background tasks, often minutes after the CLI stored its title. The CLI
   *  answers `generate_session_title` while the turn runs, and with the title
   *  it stored or is generating, so this makes no second model call. The
   *  prompt alone is the description, because the CLI titles from the prompt
   *  alone. When this yields no title, the stored summary is published and
   *  the next prompt tries again. */
  onPromptQueued(session: TitledSession, prompt: PromptRequest["prompt"]): void {
    this.askedAtPrompt = false;
    // `session.cancelled` is not checked: after a cancelled turn it stays set
    // until the next turn starts, which is after this prompt is queued.
    if (this.settled || this.explicit.active || session.queryClosed) {
      return;
    }
    if (!supportsTitleGeneration(session.query)) {
      return;
    }
    const description = promptText(prompt).trim();
    if (description.length < MIN_TITLE_CONTEXT_LENGTH) {
      return;
    }
    this.askedAtPrompt = true;
    this.startGeneration(() => this.titleFromPrompt(session, description));
  }

  /** Collect the assistant's own answer for the title. Chunks are appended
   *  verbatim so streamed text reassembles. No-op once the title is settled. */
  onAssistantText(content: ContentBlock): void {
    if (this.settled || content.type !== "text") {
      return;
    }
    this.context = appendTitleContext(this.context, content.text);
  }

  /** Drop the title state so the next turn re-evaluates. Used on
   *  `conversation_reset`, which mounts a fresh transcript under
   *  `newConversationId`. */
  reset(newConversationId?: string): void {
    if (newConversationId) {
      this.claudeSessionId = newConversationId;
    }
    this.settled = false;
    this.askedAtPrompt = false;
    this.explicit.reset();
    this.context = undefined;
    this.lastTitle = undefined;
    this.persistedTitle = undefined;
    this.forkTitle = undefined;
  }

  /** Turn-end title handling. `idle` is the SDK's turn-over signal, so it is
   *  when a title may have landed or become generatable.
   *
   *  `info.customTitle` is non-empty only once the session file holds a real
   *  title — a user `/rename` or one generated earlier; the SDK folds both into
   *  that one field. Adopt it and latch, so neither is ever titled over.
   *
   *  With no title yet, and none asked for at the latest prompt (see
   *  {@link onPromptQueued}), ask the SDK to generate one in the background
   *  from the prompts and replies so far: it is a ~2s small-model call and
   *  turn-end must not wait on it. That covers a prompt too short to title
   *  from, such as "hi". Only when that is not possible do we fall back to
   *  `summary`, which for an SDK-driven session is just the raw first prompt. */
  async onTurnEnd(session: TitledSession): Promise<void> {
    if (this.explicit.settledByClient) {
      // No title is generated over the one the client set, but a custom title
      // stored since by someone else (a `/rename`) is adopted, as before.
      const renames = this.explicit.renames;
      const info = await this.readSessionInfo(session);
      // No client change ran during the read, so the stored title is current;
      // an unchanged one is not published again.
      const stored = info?.customTitle;
      if (stored && this.explicit.settledByClient && this.explicit.renames === renames) {
        await this.publish(stored, info.lastModified);
      }
      return;
    }
    // While a client title change is in flight, the session info read below
    // could still hold the previous title.
    if (this.explicit.active) return;
    const info = await this.readSessionInfo(session);
    const inherited = await this.isInherited(info?.customTitle);
    if (this.explicit.active) return;

    if (info?.customTitle && !inherited) {
      this.settled = true;
      this.context = undefined;
      await this.publish(info.customTitle, info.lastModified);
      return;
    }

    const fallback = info?.summary
      ? { title: info.summary, lastModified: info.lastModified }
      : undefined;

    if (!this.askedAtPrompt && this.canRequest(session)) {
      const description = this.context?.trim() ?? "";
      this.startGeneration(() =>
        this.requestGenerateTitle(session, description, fallback, inherited),
      );
      return;
    }
    // Only while this session has no title of its own: `summary` degrades to the
    // raw first prompt, which must never overwrite a generated title if the
    // persisted one is slow to show up in `info`.
    if (fallback && !this.settled) {
      await this.publish(fallback.title, fallback.lastModified);
    }
  }

  /** Applies a title that the client chose (a rename, an archive or an
   *  unarchive). Settles the title for good, waits for a generation in flight
   *  so that its persisted title cannot land after this one, persists the
   *  title with `persist`, which returns what it stored, if anything, and
   *  publishes `title` unless it is undefined. A change that stored and
   *  publishes nothing leaves the title state as it was. */
  async setExplicitTitle(
    publish: string | ((stored: string | undefined) => string) | undefined,
    persist: () => Promise<string | undefined | void>,
  ): Promise<void> {
    // The state before the first of overlapping changes, which a change that
    // fails or names nothing puts back.
    if (this.explicitChanges++ === 0) {
      this.beforeExplicit = { settled: this.settled, context: this.context };
    }
    const previous = this.beforeExplicit!;
    this.settled = true;
    this.context = undefined;
    let stored: string | undefined;
    try {
      await this.explicit.apply(
        async () => {
          stored = (await persist()) ?? undefined;
          if (stored !== undefined) this.persistedTitle = stored;
          return stored !== undefined || publish !== undefined;
        },
        () => {
          this.settled = previous.settled;
          this.context ??= previous.context;
        },
      );
    } finally {
      if (--this.explicitChanges === 0) this.beforeExplicit = undefined;
    }
    const title = typeof publish === "function" ? publish(stored) : publish;
    if (title === undefined) return;
    this.lastTitle = title;
    await this.agent.client.sessionUpdate({
      sessionId: this.sessionId,
      update: { sessionUpdate: "session_info_update", title },
    });
  }

  /** Sends the session's current title and `updatedAt`, even when the client
   *  was already sent that title: a client that resumes the session may not
   *  have it. Both come from the session file, as `session/list` reports
   *  them; a session with no file yet sends the last title published, if any,
   *  without `updatedAt`. */
  async publishCurrent(session: TitledSession): Promise<void> {
    const info = await this.readSessionInfo(session);
    // A title published but not yet stored (a generated title still being
    // written) wins over `summary`, which is then only the raw first prompt.
    const stored =
      info?.customTitle || (this.settled && this.lastTitle ? undefined : info?.summary);
    const title = stored
      ? sanitizeTitle(this.agent.clientTitle?.(stored) ?? stored)
      : this.lastTitle;
    if (!title) return;
    this.lastTitle = title;
    await this.agent.client.sessionUpdate({
      sessionId: this.sessionId,
      update: {
        sessionUpdate: "session_info_update",
        title,
        ...(info ? { updatedAt: new Date(info.lastModified).toISOString() } : {}),
      },
    });
  }

  /** Records a title the CLI took, as soon as it took it. */
  rememberStoredTitle(title: string): void {
    this.persistedTitle = title;
  }

  /**
   * Adopts the session name that Claude Code reports (see
   * {@link titleChangedTo}). It sends one after each `/rename`, at the start
   * of a resumed session that has a name, after a `/clear` that keeps the
   * name, and as the echo of a client rename (`rename_session`). The name
   * settles the title, as a stored title does at turn end, unless it is the
   * title a fork inherited (see {@link isInherited}). A name that comes
   * while a client rename is in flight is skipped: it is that rename's echo,
   * or a `/rename` that a later turn end adopts (see {@link onTurnEnd}). It
   * goes out without `updatedAt`, as a client title does: the frame also
   * comes at startup, when nothing changed.
   */
  async onCliTitleChanged(title: string): Promise<void> {
    const inherited = await this.isInherited(title);
    if (this.explicit.changing) return;
    if (!inherited) {
      this.settled = true;
      this.context = undefined;
    } else if (this.settled) {
      // A resumed fork reports the title it inherited, which settles
      // nothing; a title generated since is newer.
      return;
    }
    this.rememberStoredTitle(title);
    await this.publish(title);
  }

  /** Read the SDK's stored info for this session. A missing session file or read
   *  error is non-fatal: the title is best-effort and another turn will retry. */
  private async readSessionInfo(session: TitledSession): Promise<SDKSessionInfo | undefined> {
    try {
      return await getSessionInfo(this.claudeSessionId, { dir: session.cwd });
    } catch (error) {
      this.agent.logger.error(`Session ${this.sessionId}: failed to read session info: ${error}`);
      return undefined;
    }
  }

  /** Notify the client of a title, unless it is the one we last sent. */
  private async publish(rawTitle: string, lastModified?: number): Promise<void> {
    const title = sanitizeTitle(this.agent.clientTitle?.(rawTitle) ?? rawTitle);
    if (title === this.lastTitle) {
      return;
    }
    this.lastTitle = title;
    await this.agent.client.sessionUpdate({
      sessionId: this.sessionId,
      update: {
        sessionUpdate: "session_info_update",
        title,
        ...(lastModified !== undefined ? { updatedAt: new Date(lastModified).toISOString() } : {}),
      },
    });
  }

  /** Whether to ask the SDK for a generated title now: once per session, on a
   *  live query, with enough collected text for the generator to work with. */
  private canRequest(session: TitledSession): boolean {
    if (this.settled || session.queryClosed || session.cancelled) {
      return false;
    }
    if (!supportsTitleGeneration(session.query)) {
      return false;
    }
    return (this.context?.trim().length ?? 0) >= MIN_TITLE_CONTEXT_LENGTH;
  }

  /** Latch the title and run `generation` in the background, so neither the
   *  prompt nor turn-end waits on a model call. A client title change waits
   *  for it to finish (see {@link ExplicitTitle.track}). */
  private startGeneration(generation: () => Promise<void>): void {
    this.settled = true;
    this.explicit.track(
      generation().catch((error) => {
        this.agent.logger.error(`Session ${this.sessionId}: session title update failed: ${error}`);
      }),
    );
  }

  /** The prompt-time title: the one the session file already holds (a resumed
   *  session's title, or a `/rename`), else one generated from `description`.
   *  The file is read first because the CLI checks only the titles it holds in
   *  memory before generating one. */
  private async titleFromPrompt(session: TitledSession, description: string): Promise<void> {
    const info = await this.readSessionInfo(session);
    const inherited = await this.isInherited(info?.customTitle);
    if (this.agent.sessions[this.sessionId] !== session || this.explicit.active) {
      return;
    }
    if (info?.customTitle && !inherited) {
      this.context = undefined;
      await this.publish(info.customTitle, info.lastModified);
      return;
    }
    const fallback = info?.summary
      ? { title: info.summary, lastModified: info.lastModified }
      : undefined;
    await this.requestGenerateTitle(session, description, fallback, inherited);
  }

  /** Whether `title` is the custom title that the session inherited as a
   *  fork, which a title generated for the session replaces. */
  private async isInherited(title: string | undefined): Promise<boolean> {
    if (!title) return false;
    this.forkTitle ??= findTranscript(this.claudeSessionId)
      .then((file) => (file ? readForkTitle(file) : undefined))
      .catch((error) => {
        this.agent.logger.error(
          `Session ${this.sessionId}: failed to read the title of the fork: ${error}`,
        );
        this.forkTitle = undefined;
        return undefined;
      });
    return title === (await this.forkTitle);
  }

  /** Generate a title from `description` and publish it. `persist` writes it
   *  to the session file, which is what carries it into `session/list` and
   *  `session/load`. A null or failed generation releases the latch so a later
   *  prompt or turn end retries, and publishes `fallback` (the stored summary)
   *  so a backend that can't generate titles is no worse off than before.
   *
   *  `replacing` is set when the session holds the custom title it inherited
   *  as a fork. The CLI answers a `persist` request with the custom title it
   *  holds, so the title is generated without `persist` and stored with
   *  `rename_session`, which replaces the custom title. */
  private async requestGenerateTitle(
    session: TitledSession,
    description: string,
    fallback: TitleFallback | undefined,
    replacing = false,
  ): Promise<void> {
    const query = session.query as TitleCapableQuery;
    let title: string | null = null;

    try {
      title = (await query.generateSessionTitle?.(description, { persist: !replacing })) ?? null;
    } catch (error) {
      this.agent.logger.error(
        `Session ${this.sessionId}: failed to generate a session title: ${error}`,
      );
    }

    // A session torn down or replaced while the title was in flight must not
    // adopt it, and a title the client set meanwhile wins.
    if (this.agent.sessions[this.sessionId] !== session || this.explicit.active) {
      return;
    }

    if (!title) {
      this.settled = false;

      if (fallback) {
        await this.publish(fallback.title, fallback.lastModified);
      }
      return;
    }

    if (replacing) {
      try {
        await query.renameSession!(title, this.claudeSessionId);
      } catch (error) {
        this.agent.logger.error(
          `Session ${this.sessionId}: failed to store the generated title: ${error}`,
        );
        this.settled = false;
        return;
      }
    }

    this.context = undefined;
    await this.publish(title, Date.now());
  }
}
