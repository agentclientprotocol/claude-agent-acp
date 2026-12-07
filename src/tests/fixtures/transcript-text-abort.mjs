/* global AbortController */
import assert from "node:assert/strict";
import process from "node:process";
import { setTimeout } from "node:timers/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { readTranscriptText } from "../../session-index/transcript-text.js";

const [filePath, sessionId, timing] = process.argv.slice(2);
const controller = new AbortController();
const reason = RequestError.requestCancelled();
const originalOpen = fs.open;
let handle;
let stream;
let armed = true;
fs.open = async (...args) => {
  const file = await originalOpen(...args);
  if (args[0] !== filePath || !armed) return file;
  handle = file;
  if (timing === "after-open") controller.abort(reason);
  const stat = file.stat.bind(file);
  file.stat = async (...options) => {
    const result = await stat(...options);
    if (timing === "after-stat") controller.abort(reason);
    return result;
  };
  const create = file.createReadStream.bind(file);
  file.createReadStream = (...options) => {
    stream = create(...options);
    if (timing === "in-flight") stream.once("data", () => controller.abort(reason));
    return stream;
  };
  return file;
};
syncBuiltinESMExports();
const row = { filePath, sessionId };
const failures = [];
await assert.rejects(
  readTranscriptText(row, "transcriptTextSnapshot", controller.signal, (...args) =>
    failures.push(args),
  ),
  (error) => error === reason,
);
assert.equal(handle.fd, -1);
assert.deepEqual(failures, []);
armed = false;
// Let the real stream deliver any deferred error, with no global error handler.
await setTimeout(30);
if (timing === "in-flight") assert.equal(stream.closed, true);
const later = await readTranscriptText(row, "transcriptTextSnapshot");
assert.deepEqual(later.messages, [{ role: "user", text: "surviving read" }]);
process.stdout.write("survived\n");
