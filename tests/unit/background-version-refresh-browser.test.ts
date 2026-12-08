/** Provider client identity getters use bundled values in browser and server runtimes. */
import test from "node:test";
import assert from "node:assert/strict";

// Installed before any import: some modules capture `fetch` at load time.
const fetchCalls: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  fetchCalls.push(
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  );
  return new Response("{}", { status: 503 });
}) as typeof fetch;

const codex = await import("../../open-sse/config/codexClient.ts");
const profiles = await import("../../open-sse/config/providerHeaderProfiles.ts");
const kimi = await import("../../open-sse/config/providers/registry/kimi/coding/runtime.ts");
const zed = await import("../../open-sse/executors/zedClientVersion.ts");
const opencode = await import("../../open-sse/utils/opencodeHeaders.ts");
const claude = await import("../../src/shared/constants/claudeCodeClient.ts");
const gemini = await import("../../src/shared/constants/geminiCliClient.ts");

type Getter = {
  name: string;
  host: RegExp;
  call: () => unknown;
  reset: () => void;
};

const GETTERS: Getter[] = [
  {
    name: "Codex CLI (GitHub releases)",
    host: /api\.github\.com\/repos\/openai\/codex/,
    call: () => codex.getCodexClientVersion(),
    reset: () => codex.clearCodexClientVersionCache(),
  },
  {
    name: "Zed (GitHub releases)",
    host: /api\.github\.com\/repos\/zed-industries\/zed/,
    call: () => zed.getZedClientVersion(),
    reset: () => zed.resetZedClientVersionCache(),
  },
  {
    name: "GitHub Copilot CLI (npm)",
    host: /registry\.npmjs\.org\/@github\/copilot/,
    call: () => profiles.getGitHubCopilotCliVersion(),
    reset: () => profiles.resetGitHubCopilotCliVersionCache(),
  },
  {
    name: "Qwen Code (npm)",
    host: /registry\.npmjs\.org\/@qwen-code/,
    call: () => profiles.getQwenCliVersion(),
    reset: () => profiles.resetQwenCliVersionCache(),
  },
  {
    name: "CodeBuddy CN (npm)",
    host: /registry\.npmjs\.org\/@tencent-ai\/codebuddy-code/,
    call: () => profiles.getCodeBuddyCnUserAgent(),
    reset: () => profiles.resetCodeBuddyCnVersionCache(),
  },
  {
    name: "Kimi Code CLI (npm)",
    host: /registry\.npmjs\.org\/@moonshot-ai\/kimi-code/,
    call: () => kimi.getKimiCodeCliVersion(),
    reset: () => kimi.resetKimiCodeCliVersionCache(),
  },
  {
    name: "OpenCode CLI (npm)",
    host: /registry\.npmjs\.org\/opencode-ai/,
    call: () => opencode.resolveOpencodeCliDefaults("opencode", false),
    reset: () => {},
  },
  {
    name: "Claude Code (npm)",
    host: /registry\.npmjs\.org\/@anthropic-ai\/claude-code/,
    call: () => claude.getClaudeCodeClientVersion(),
    reset: () => claude.resetClaudeCodeClientVersionCache(),
  },
  {
    name: "Gemini CLI (npm)",
    host: /registry\.npmjs\.org\/@google\/gemini-cli/,
    call: () => gemini.getGeminiCliClientVersion(),
    reset: () => gemini.resetGeminiCliClientVersionCache(),
  },
];

// The getters skip their refresh under a test runner; clear those markers for the
// duration of each check so the production path is the one exercised.
const RUNNER_ENV = ["NODE_TEST_CONTEXT", "VITEST", "NODE_ENV"] as const;

async function outsideTestRunner<T>(fn: () => Promise<T>): Promise<T> {
  const saved = RUNNER_ENV.map((key) => [key, process.env[key]] as const);
  for (const key of RUNNER_ENV) delete process.env[key];
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withBrowserWindow<T>(fn: () => Promise<T>): Promise<T> {
  const g = globalThis as { window?: unknown };
  g.window = {};
  try {
    return await fn();
  } finally {
    delete g.window;
  }
}

/** Runs the getter and lets any started refresh reach its fetch and settle. */
async function fetchesStartedBy(getter: Getter): Promise<number> {
  const before = fetchCalls.filter((url) => getter.host.test(url)).length;
  getter.call();
  await new Promise((resolve) => setTimeout(resolve, 20));
  return fetchCalls.filter((url) => getter.host.test(url)).length - before;
}

test.after(() => {
  globalThis.fetch = realFetch;
});

for (const getter of GETTERS) {
  test(`${getter.name}: uses a bundled identity in browser and server runtimes`, async () => {
    getter.reset();
    const fromBrowser = await outsideTestRunner(() =>
      withBrowserWindow(() => fetchesStartedBy(getter))
    );
    assert.equal(fromBrowser, 0, `${getter.name} fetched from a browser runtime`);

    getter.reset();
    const fromServer = await outsideTestRunner(() => fetchesStartedBy(getter));
    assert.equal(fromServer, 0, `${getter.name} fetched from a server runtime`);
    getter.reset();
  });
}

test("repeated Codex identity reads keep a bundled value without starting a refresh", async () => {
  codex.clearCodexClientVersionCache();
  const version = await outsideTestRunner(async () => {
    const value = codex.getCodexClientVersion();
    for (let i = 0; i < 5; i++) assert.equal(codex.getCodexClientVersion(), value);
    return value;
  });
  assert.match(version, /\d+\.\d+\.\d+/);
  assert.deepEqual(fetchCalls, []);
});
