// Cursor login remains local after the explicitly requested OAuth exchange.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omni-cursor-poll-sync-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "cursor-poll-sync-api-key-secret";
process.env.JWT_SECRET = "cursor-poll-sync-jwt-secret";
process.env.CLOUD_URL = "https://cloud.example.test";

const core = await import("../../src/lib/db/core.ts");
const { updateSettings } = await import("../../src/lib/db/settings.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const { getProviderConnections } = await import("../../src/lib/db/providers.ts");
const cursorLogin = await import("../../src/lib/oauth/services/cursorLogin.ts");
const cursorPollRoute = await import("../../src/app/api/oauth/cursor/login/poll/route.ts");

const originalFetch = globalThis.fetch;
let syncUrls: string[] = [];
let loginPolls = 0;

await updateSettings({
  requireLogin: true,
  password: "configured-password-hash",
  cloudEnabled: true,
});
const manageKey = await apiKeysDb.createApiKey("manage", "machine1234567890", ["manage"]);

test.beforeEach(() => {
  syncUrls = [];
  loginPolls = 0;
  cursorLogin.clearCursorLoginSessions();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://api2.cursor.sh/auth/poll")) {
      loginPolls++;
      return Response.json({ accessToken: "cursor-access-token", refreshToken: "cursor-refresh" });
    }
    if (url.startsWith("https://cloud.example.test/sync/")) {
      syncUrls.push(url);
      return new Response("{}", { status: 500 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
});

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("a successful Cursor login persists locally with legacy cloud sync enabled", async () => {
  const { sessionId } = cursorLogin.createCursorLoginSession({
    verifier: "verifier",
    challenge: "challenge",
    uuid: "uuid-18603",
    loginUrl: "https://cursor.com/loginDeepControl",
  });

  const response = await cursorPollRoute.POST(
    new Request("http://omniroute.example/api/oauth/cursor/login/poll", {
      method: "POST",
      headers: { authorization: `Bearer ${manageKey.key}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId }),
    })
  );
  assert.equal(response.status, 200);

  const body = await response.json();
  assert.equal(body.status, "ok");
  const connections = await getProviderConnections({ provider: "cursor" });
  assert.ok(connections.some((connection) => connection.id === body.connection.id));
  assert.equal(loginPolls, 1);
  assert.deepEqual(syncUrls, []);
});
