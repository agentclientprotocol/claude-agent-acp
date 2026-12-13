import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach } from "vitest";

// The agent reads the user settings tier from CLAUDE_CONFIG_DIR, or ~/.claude
// when it is unset (paths.ts). Without this, the developer's own config leaks
// into tests: a ~/.claude/settings.json with `"model": "sonnet"` makes a fresh
// session start on that model, so tests that expect the SDK's default model
// fail on that machine and pass in CI. Every test gets its own empty config
// directory instead. A test that needs config files writes them there, or
// points CLAUDE_CONFIG_DIR somewhere else itself.
let original: string | undefined;
let dir: string | undefined;

beforeEach(() => {
  original = process.env.CLAUDE_CONFIG_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-acp-test-config-"));
  process.env.CLAUDE_CONFIG_DIR = dir;
});

afterEach(() => {
  if (original === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = original;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});
