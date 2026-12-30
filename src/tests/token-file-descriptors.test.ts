import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStatusReporter } from "../auth-status-reporter.js";
import { createEnvForProvider } from "../providers.js";
import {
  captureTokenFileDescriptors,
  prepareTokenFdSpawn,
  resetTokenFileDescriptors,
  withTokenFileDescriptors,
} from "../token-file-descriptors.js";

/**
 * Fake `claude` CLI for #1701: reports `loggedIn: true` only when the
 * descriptor named by `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` or
 * `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR` is open and carries the expected token,
 * and exits 2 if the token leaked into the environment.
 */
function makeFdCheckingCli(dir: string, expectedToken: string): string {
  const scriptPath = join(dir, "fake-claude.mjs");
  const script = `#!/usr/bin/env node
import { readFileSync } from "node:fs";

const env = process.env;
if (
  env.CLAUDE_CODE_OAUTH_TOKEN === ${JSON.stringify(expectedToken)} ||
  env.ANTHROPIC_API_KEY === ${JSON.stringify(expectedToken)}
) {
  process.stderr.write("token leaked into environment\\n");
  process.exit(2);
}

function readFd(raw) {
  if (!raw) return null;
  try {
    return readFileSync(Number(raw), "utf8").trim();
  } catch {
    return null;
  }
}

const oauthToken = readFd(env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR);
const apiKey = readFd(env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR);

if (process.argv[2] === "dump") {
  process.stderr.write("stderr-ok\\n");
  process.stdout.write(JSON.stringify({
    oauthFd: env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR ?? null,
    apiKeyFd: env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR ?? null,
    oauthToken,
    apiKey,
  }));
  process.exit(0);
}

if (oauthToken === ${JSON.stringify(expectedToken)}) {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" }));
  process.exit(0);
}
if (apiKey === ${JSON.stringify(expectedToken)}) {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY" }));
  process.exit(0);
}
process.stdout.write(JSON.stringify({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" }));
process.exit(1);
`;
  writeFileSync(scriptPath, script, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe("token file descriptors (#1701)", () => {
  const tempDirs: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};

  function setEnv(key: string, value: string | undefined): void {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "acp-token-fd-"));
    tempDirs.push(dir);
    return dir;
  }

  function openTokenFile(dir: string, name: string, token: string): number {
    const file = join(dir, name);
    writeFileSync(file, `${token}\n`, "utf8");
    return openSync(file, "r");
  }

  afterEach(() => {
    resetTokenFileDescriptors();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
      delete savedEnv[key];
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "sk-ant-oat01-test-repro-1701", "account"],
    ["CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "sk-ant-api03-test-repro-1701", "api_key"],
  ] as const)(
    "delivers %s to repeated claude auth status probes without leaking the token into env",
    async (envVar, token, expectedKind) => {
      const dir = makeTempDir();
      const fd = openTokenFile(dir, `${envVar}.txt`, token);
      const fakeCli = makeFdCheckingCli(dir, token);

      setEnv("CLAUDE_CODE_EXECUTABLE", fakeCli);
      setEnv(envVar, String(fd));

      const reporter = new AuthStatusReporter({
        push: async () => {},
        pushAcp: async () => {},
        logger: { log: () => {}, error: () => {} },
        gatewayLogin: () => false,
        providerOverride: () => false,
      });

      const first = await reporter.probe({ fresh: true });
      const second = await reporter.probe({ fresh: true });

      expect(first?.kind).toBe(expectedKind);
      expect(second?.kind).toBe(expectedKind);
    },
  );

  it("delivers both token descriptors via withTokenFileDescriptors to repeated SDK spawns and forwards stderr and onProcessExit", async () => {
    const dir = makeTempDir();
    const oauthToken = "sk-ant-oat01-both-1701";
    const apiKey = "sk-ant-api03-both-1701";
    const oauthFd = openTokenFile(dir, "oauth.txt", oauthToken);
    const apiKeyFd = openTokenFile(dir, "apikey.txt", apiKey);
    const fakeCli = makeFdCheckingCli(dir, oauthToken);

    setEnv("CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", String(oauthFd));
    setEnv("CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", String(apiKeyFd));
    captureTokenFileDescriptors(process.env);

    const stderrChunks: string[] = [];
    const exitCodes: Array<number | null> = [];
    const wrapped = withTokenFileDescriptors({
      env: { ...process.env },
      stderr: (chunk) => stderrChunks.push(chunk),
    });
    expect(wrapped.spawnClaudeCodeProcess).toBeTypeOf("function");

    // Attach onProcessExit after wrapping, matching v2/agent.ts.
    (wrapped as { onProcessExit?: (code: number | null) => void }).onProcessExit = (code) => {
      exitCodes.push(code);
    };

    const runOnce = () =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const child = wrapped.spawnClaudeCodeProcess!({
          command: fakeCli,
          args: ["dump"],
          cwd: dir,
          env: { ...process.env },
          signal: new AbortController().signal,
        });
        let out = "";
        child.stdout.on("data", (d: Buffer) => {
          out += d.toString("utf8");
        });
        child.on("error", reject);
        child.on("exit", (code) => {
          if (code !== 0) reject(new Error(`exit ${code}`));
          else resolve(JSON.parse(out));
        });
      });

    const first = await runOnce();
    const second = await runOnce();

    for (const result of [first, second]) {
      expect(result).toEqual({
        oauthFd: "3",
        apiKeyFd: "4",
        oauthToken,
        apiKey,
      });
    }
    expect(stderrChunks.join("")).toContain("stderr-ok");
    expect(exitCodes).toEqual([0, 0]);
  });

  it("omits token pipes when the child env clears the descriptor (e.g. provider override)", () => {
    const dir = makeTempDir();
    const fd = openTokenFile(dir, "oauth.txt", "sk-ant-oat01-cleared");
    setEnv("CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", String(fd));
    captureTokenFileDescriptors(process.env);

    const providerEnv = createEnvForProvider({
      apiType: "anthropic",
      baseUrl: "https://gateway.example",
      headers: {},
    });
    expect(providerEnv.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR).toBe("");
    expect(providerEnv.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR).toBe("");

    const childEnv = { ...process.env, ...providerEnv };
    expect(prepareTokenFdSpawn(["pipe", "pipe", "pipe"], childEnv)).toBeUndefined();

    const opts = { env: childEnv };
    expect(withTokenFileDescriptors(opts)).toBe(opts);
  });

  it("preserves a caller-supplied spawnClaudeCodeProcess", () => {
    const dir = makeTempDir();
    const fd = openTokenFile(dir, "oauth.txt", "sk-ant-oat01-custom");
    setEnv("CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", String(fd));
    captureTokenFileDescriptors(process.env);

    const customSpawn = vi.fn();
    const opts = { env: { ...process.env }, spawnClaudeCodeProcess: customSpawn };
    expect(withTokenFileDescriptors(opts)).toBe(opts);
  });

  it.each(["0", "1", "2", "-1", "not-a-fd", "999999"])(
    "ignores invalid or unreadable descriptor value %j without throwing",
    (raw) => {
      const logger = { error: vi.fn() };
      setEnv("CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", raw);
      expect(() => captureTokenFileDescriptors(process.env, logger)).not.toThrow();
      expect(prepareTokenFdSpawn(["pipe", "pipe", "pipe"], process.env)).toBeUndefined();
      if (raw === "999999") {
        expect(logger.error).toHaveBeenCalledOnce();
      }
    },
  );
});
