import { defineConfig } from "vitest/config";

// Runs that exercise the real Claude CLI opt in with these variables.
const usesRealCli =
  Boolean(process.env.RUN_INTEGRATION_TESTS) || process.env.RUN_LIVE_CAPABILITY_AUDIT === "true";

// The agent runs `claude auth status` in the background on every
// initialize and prompt. Pointing it at a CLI that exits at once keeps
// tests off the machine's real CLI and Claude config, and stops a run
// from outliving its test (it wrote into temp config dirs being deleted).
const env: Record<string, string> = {
  ...(usesRealCli ? {} : { CLAUDE_CODE_EXECUTABLE: "/usr/bin/false" }),
  // The tool card settings change rendered output; a value exported in the
  // developer's shell must not change test results. Empty reads as unset.
  CLAUDE_ACP_TOOL_PREVIEW_LINES: "",
  CLAUDE_ACP_SHORT_COMMAND_TITLES: "",
};

export default defineConfig({
  resolve: {
    alias: {
      "@": "/src",
    },
  },
  test: {
    watch: false,
    globals: true,
    environment: "node",
    // setup-no-network applies to real-CLI runs too: the gateway listing runs in
    // the test process, and tests point `providers/set` at fake URLs like
    // gateway.example.com. setup-isolated-config does not: a real-CLI run keeps
    // the machine's config, where the CLI reads its login.
    setupFiles: [
      "src/tests/setup-no-network.ts",
      ...(usesRealCli ? [] : ["src/tests/setup-isolated-config.ts"]),
    ],
    env,
    include: [
      "src/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}",
      // Release tooling lives in scripts/ rather than src/ so it stays outside tsc's
      // rootDir and out of the published tarball; its tests have to follow it there.
      "scripts/**/*.{test,spec}.mjs",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
    },
  },
});
