/** Kimi Code headers use the bundled CLI version or an operator override. */
import assert from "node:assert/strict";
import test from "node:test";

const canonical = await import("../../open-sse/config/providers/registry/kimi/coding/runtime.ts");

async function withEnv<T>(
  entries: Record<string, string | undefined>,
  fn: () => T | Promise<T>
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(entries)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

/** Observe any deferred lookup the synchronous getter starts. */
async function flushBackgroundFetch(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test.afterEach(() => {
  canonical.resetKimiCodeCliVersionCache();
  canonical.resetKimiCodeCliVersionFetch();
});

test("ordinary identity reads stay on the pin without asking npm for a newer version", async () => {
  let requests = 0;
  canonical.setKimiCodeCliVersionFetch(async () => {
    requests += 1;
    return Response.json({ version: "999.0.0" });
  });

  // Remove the runner marker so this exercises ordinary process behavior.
  await withEnv({ KIMI_CLI_VERSION: undefined, NODE_TEST_CONTEXT: undefined }, async () => {
    assert.equal(canonical.getKimiCodeCliVersion(), canonical.KIMI_CODE_CLI_VERSION);
    await flushBackgroundFetch();
    assert.equal(canonical.getKimiCodeCliVersion(), canonical.KIMI_CODE_CLI_VERSION);
    assert.equal(canonical.getKimiCodeCliUserAgent(), `kimi-code-cli/${canonical.KIMI_CODE_CLI_VERSION}`);
  });
  assert.equal(requests, 0);
});

test("an operator version override applies without asking npm", async () => {
  let requests = 0;
  canonical.setKimiCodeCliVersionFetch(async () => {
    requests += 1;
    throw new Error("unexpected npm lookup");
  });

  await withEnv({ KIMI_CLI_VERSION: "2.1.2", NODE_TEST_CONTEXT: undefined }, async () => {
    assert.equal(canonical.getKimiCodeCliVersion(), "2.1.2");
    await flushBackgroundFetch();
    assert.equal(canonical.getKimiCodeCliUserAgent(), "kimi-code-cli/2.1.2");
  });
  assert.equal(requests, 0);
});
