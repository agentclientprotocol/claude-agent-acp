/**
 * The cwd of a session that the SDK lists without one.
 *
 * The SDK `listSessions` takes a session's cwd from the head of its
 * transcript only (the first 64 KB). A first prompt with a large image, which
 * the transcript stores as base64, can push every record that names a cwd
 * past the head: the SDK then lists the session without a cwd. Such a session
 * is still there, and `session/load` and `session/resume` still open it.
 *
 * Its cwd is recovered as the session index recovers it (see
 * `SessionIndex.readMetadata`): the cwd of a relocation in the tail, else the
 * last cwd of the tail or one of its ancestors, whichever encodes to the
 * project directory that holds the transcript.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isSessionId, projectsRoot } from "../paths.js";
import { pathAndAncestors, projectDirsOf } from "./project-dirs.js";
import { recoverProjectCwd } from "./session-index.js";
import { readHeadTail, relocatedCwd, scanTranscriptFile } from "./transcript-scan.js";

/**
 * The cwd of the transcript of `sessionId`, or `undefined` when none is
 * found. `dir`, when the list was asked for one, limits the search to the
 * project directories of that path.
 */
export async function recoverListedCwd(
  sessionId: string,
  dir?: string,
): Promise<string | undefined> {
  if (!isSessionId(sessionId)) return undefined;
  const root = projectsRoot();
  let entries: string[];
  try {
    entries = await fs.readdir(root);
  } catch {
    return undefined;
  }
  for (const dirName of dir ? projectDirsOf(dir, entries) : entries) {
    const filePath = path.join(root, dirName, `${sessionId}.jsonl`);
    let size: number;
    try {
      const stats = await fs.stat(filePath);
      if (!stats.isFile()) continue;
      size = stats.size;
    } catch {
      continue;
    }
    try {
      const headTail = await readHeadTail(filePath, size);
      const facts = await scanTranscriptFile(filePath, size, headTail);
      return await recoverProjectCwd(dirName, [
        relocatedCwd(headTail.tail),
        facts.headCwd,
        ...(facts.tailCwd ? pathAndAncestors(facts.tailCwd) : []),
      ]);
    } catch {
      return undefined;
    }
  }
  return undefined;
}
