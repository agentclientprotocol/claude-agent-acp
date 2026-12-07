import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { Query } from "@anthropic-ai/claude-agent-sdk";

/** Extension request that asks Claude a side question about the session, the
 *  CLI's `/btw`: Claude answers from the session's context, without tools, and
 *  neither the question nor the answer enters the transcript. It runs beside a
 *  turn in flight, so a client can ask while Claude works. Served on ACP v1
 *  only, like `_session/steering`, and advertised through
 *  `InitializeResponse._meta.sideQuestion.supported`. */
export const SIDE_QUESTION_METHOD = "_session/side_question";

export type SideQuestionRequest = {
  sessionId: string;
  question: string;
};

/** The answer goes in the response only: a `session/update` sent while a turn
 *  runs would land inside that turn's output. */
export type SideQuestionResponse = {
  answer: string;
};

export function parseSideQuestionRequest(params: unknown): SideQuestionRequest {
  if (!params || typeof params !== "object") {
    throw RequestError.invalidParams(undefined, "side question params must be an object");
  }
  const { sessionId, question } = params as Record<string, unknown>;
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw RequestError.invalidParams(
      undefined,
      "side question params require a non-empty sessionId",
    );
  }
  if (typeof question !== "string" || question.trim().length === 0) {
    throw RequestError.invalidParams(
      undefined,
      "side question params require a non-empty question",
    );
  }
  return { sessionId, question: question.trim() };
}

// `askSideQuestion` is on the SDK's query but missing from its type declarations.
type SideQuestionQuery = Query & {
  askSideQuestion(
    question: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ response: string } | null>;
};

function supportsSideQuestions(query: Query): query is SideQuestionQuery {
  return typeof (query as Partial<SideQuestionQuery>).askSideQuestion === "function";
}

/** Asks Claude Code through the session's query. `signal` stops the question
 *  when the client cancels the request. */
export async function askSideQuestion(
  query: Query,
  question: string,
  signal?: AbortSignal,
): Promise<SideQuestionResponse> {
  if (!supportsSideQuestions(query)) {
    throw RequestError.internalError(
      undefined,
      "This Claude Code version can't answer side questions. Update Claude Code and try again.",
    );
  }
  let answer: { response: string } | null;
  try {
    answer = await query.askSideQuestion(question, { signal });
  } catch (error) {
    if (signal?.aborted) {
      throw RequestError.requestCancelled(undefined, "The side question was cancelled.");
    }
    throw error;
  }
  if (answer === null) {
    throw RequestError.internalError(
      undefined,
      "Claude Code returned no answer to the side question. Try again.",
    );
  }
  return { answer: answer.response };
}
