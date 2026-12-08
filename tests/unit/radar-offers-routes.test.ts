import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SignJWT } from "jose";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-radar-offers-routes-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.STORAGE_ENCRYPTION_KEY = "test-encryption-key-for-radar-offers-routes-32b!";
process.env.JWT_SECRET = "test-jwt-secret-for-radar-offers-routes";
process.env.INITIAL_PASSWORD = "test-bootstrap-password-for-radar-offers-routes";

const core = await import("../../src/lib/db/core.ts");
const radarDb = await import("../../src/lib/db/radar.ts");

async function authHeaders(): Promise<Record<string, string>> {
  const token = await new SignJWT({ authenticated: true })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(process.env.JWT_SECRET));
  return { Cookie: `auth_token=${token}` };
}

function resetStorage(): void {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
}

function request(
  pathname: string,
  method: "GET" | "POST",
  headers: Record<string, string> = {},
  body?: unknown
) {
  return new Request(`http://localhost:20128${pathname}`, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.RADAR_ENABLED;
  delete process.env.STORAGE_ENCRYPTION_KEY;
});

test("offers routes are inert before auth when the feature flag is off", async () => {
  resetStorage();
  process.env.RADAR_ENABLED = "false";
  const { GET } = await import("../../src/app/api/radar/offers/route.ts");
  const { POST } = await import("../../src/app/api/radar/offers/sync/route.ts");

  assert.equal((await GET(request("/api/radar/offers", "GET"))).status, 404);
  assert.equal((await POST(request("/api/radar/offers/sync", "POST"))).status, 404);
});

test("offers stay retired even for an authenticated caller with a saved opt-in", async (t) => {
  resetStorage();
  process.env.RADAR_ENABLED = "true";
  const payload = fs.readFileSync(
    new URL("../fixtures/radar-offers-canonical.json", import.meta.url),
    "utf8"
  );
  radarDb.setRadarOptIn(true);
  radarDb.setRadarOffersCache({
    version: "2026.08.09.1",
    tier: "live",
    payload,
    signature: "fixture-signature",
    fetchedAt: "2026-08-09T12:05:00.000Z",
  });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  const { GET } = await import("../../src/app/api/radar/offers/route.ts");
  const { POST } = await import("../../src/app/api/radar/offers/sync/route.ts");
  for (const headers of [{}, await authHeaders()]) {
    const get = await GET(request("/api/radar/offers", "GET", headers));
    const post = await POST(request("/api/radar/offers/sync", "POST", headers, {}));
    assert.equal(get.status, 404);
    assert.equal(post.status, 404);
    assert.doesNotMatch(await get.text(), /fixture-signature|omr_/);
    assert.doesNotMatch(await post.text(), /fixture-signature|omr_/);
  }
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(radarDb.getRadarOffersCache()?.payload, payload);
});

test("the shared sync route declines old requests before invoking a feed", async () => {
  resetStorage();
  process.env.RADAR_ENABLED = "true";
  const { handleRadarFeedSync } = await import("../../src/app/api/radar/syncHandler.ts");
  let calls = 0;
  const sync = async () => {
    calls += 1;
    return { status: "test" };
  };

  for (const body of [{ unexpected: true }, {}]) {
    const response = await handleRadarFeedSync(
      request("/api/radar/offers/sync", "POST", await authHeaders(), body),
      sync,
      "Sync failed"
    );
    assert.equal(response.status, 404);
  }
  assert.equal(calls, 0);
});

test("local offer routes never call the private server directly", () => {
  for (const file of [
    "src/app/api/radar/offers/route.ts",
    "src/app/api/radar/offers/sync/route.ts",
  ]) {
    const source = fs.readFileSync(path.resolve(process.cwd(), file), "utf8");
    assert.ok(!/fetch\(/.test(source), `${file} must stay local-only`);
  }
});
