// Regression for #6570. Key creation is local even when a saved Cloud Sync
// preference and unreachable legacy cloud URL remain on disk.
import { randomBytes } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeManagementSessionRequest } from "../helpers/managementSession.ts";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-api-keys-nohang-6570-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = randomBytes(32).toString("hex");
process.env.CLOUD_URL = "http://cloud.example";

const core = await import("../../src/lib/db/core.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const { updateSettings, getSettings } = await import("@/lib/db/settings");
const localDb = { updateSettings, getSettings };
const listRoute = await import("../../src/app/api/keys/route.ts");

async function resetStorage() {
  delete process.env.INITIAL_PASSWORD;
  core.resetDbInstance();
  apiKeysDb.resetApiKeyState();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

async function enableManagementAuth() {
  process.env.INITIAL_PASSWORD = "bootstrap-password";
  await localDb.updateSettings({ requireLogin: true, password: "" });
}

test.beforeEach(async () => {
  await resetStorage();
});

test.after(async () => {
  await resetStorage();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  core.resetDbInstance();
});

test("POST /api/keys creates a local key without forwarding it to legacy Cloud Sync", async () => {
  await enableManagementAuth();
  // A saved opt-in from an older install must remain inert.
  await localDb.updateSettings({ cloudEnabled: true });
  const settings = await localDb.getSettings();
  assert.equal(settings.cloudEnabled, true, "this fixture explicitly enables cloud sync");

  const originalFetch = globalThis.fetch;
  // Count even a fire-and-forget attempt to reach the retired service.
  let fetchWasCalled = false;
  globalThis.fetch = (() => {
    fetchWasCalled = true;
    return new Promise(() => {
      /* never resolves — simulates a hung/unreachable outbound network call */
    });
  }) as typeof fetch;

  try {
    const start = Date.now();
    const response = await Promise.race([
      listRoute.POST(
        await makeManagementSessionRequest("http://localhost/api/keys", {
          method: "POST",
          body: { name: "Fresh Install Key" },
        })
      ),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("POST /api/keys did not respond within 2s")), 2000)
      ),
    ]);
    const elapsedMs = Date.now() - start;

    const body = (await (response as Response).json()) as { key: string };
    assert.equal((response as Response).status, 201);
    assert.match(body.key, /^sk-[a-z0-9-]+/i);
    assert.ok(
      elapsedMs < 2000,
      `expected POST /api/keys to resolve well under 2s even with a hung Cloud fetch, took ${elapsedMs}ms`
    );

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fetchWasCalled, false, "key creation attempted outbound fetch");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
