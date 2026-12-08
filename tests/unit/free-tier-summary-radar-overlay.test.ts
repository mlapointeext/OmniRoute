/** The summary serves the bundled catalog while preserving historical Radar data on disk. */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SignJWT } from "jose";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-free-tier-summary-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.STORAGE_ENCRYPTION_KEY = "test-encryption-key-for-free-tier-summary-tests-32b";
process.env.JWT_SECRET = "test-jwt-secret-for-free-tier-summary-tests";
process.env.INITIAL_PASSWORD = "test-bootstrap-password-for-free-tier-summary-tests";
delete process.env.RADAR_ENABLED;

const core = await import("../../src/lib/db/core.ts");
const radarDb = await import("../../src/lib/db/radar.ts");
const { GET } = await import("../../src/app/api/free-tier/summary/route.ts");
const { computeFreeModelTotals } = await import("../../open-sse/config/freeModelCatalog.ts");
const { FREE_CATALOG_CURATED_AT } = await import("../../open-sse/config/freeModelCatalog.data.ts");
const { FREE_MODEL_BUDGETS } = await import("../../open-sse/config/freeModelCatalog.data.ts");

// Anchored on the shipped catalog's curation date so the suite cannot rot the
// next time the catalog is curated: a fixed literal would silently become older
// than the baseline and change what the route is expected to serve.
const GEN_AT = `${FREE_CATALOG_CURATED_AT}T12:00:00.000Z`;
const FETCHED_AT = `${FREE_CATALOG_CURATED_AT}T18:00:00.000Z`;
const OVERLAY_TOKENS = 1_234_567;
const DISABLED_TOKENS = 9_999_999;

async function authCookieHeader(): Promise<string> {
  const secret = new TextEncoder().encode(process.env.JWT_SECRET);
  const token = await new SignJWT({ authenticated: true })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(secret);
  return `auth_token=${token}`;
}

function feedPayload(tier: "community" | "live") {
  return {
    feed: "omniroute-radar",
    schemaVersion: 1,
    version: "2026.08.25.1",
    generatedAt: GEN_AT,
    tier,
    counts: { providers: 1, models: 2 },
    providers: [{ id: "test-radar", name: "Test Radar" }],
    models: [
      {
        provider: "test-radar",
        modelId: "overlay-model",
        displayName: "Overlay Model",
        familyId: null,
        freeType: "recurring-monthly",
        budget: { kind: "per_model", tokensPerMonth: OVERLAY_TOKENS },
        limits: { rpm: null, rpd: null, tpm: null, tpd: null },
        contextWindow: null,
        capabilities: { tools: false, vision: false, thinking: false },
        trainsOnPrompts: null,
        tosRisk: "ok",
        setup: null,
        enabled: true,
      },
      {
        provider: "test-radar",
        modelId: "retired-model",
        displayName: "Retired Model",
        familyId: null,
        freeType: "recurring-monthly",
        budget: { kind: "per_model", tokensPerMonth: DISABLED_TOKENS },
        limits: { rpm: null, rpd: null, tpm: null, tpd: null },
        contextWindow: null,
        capabilities: { tools: false, vision: false, thinking: false },
        trainsOnPrompts: null,
        tosRisk: "ok",
        setup: null,
        enabled: false,
      },
    ],
    quirks: [],
    totals: {
      dedupedTokensPerMonth: OVERLAY_TOKENS + DISABLED_TOKENS,
      modelCount: 2,
      poolCount: 0,
    },
  };
}

function resetState() {
  core.resetDbInstance();
  try {
    if (fs.existsSync(TEST_DATA_DIR))
      fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // ignore
  }
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  process.env.RADAR_ENABLED = "true";
  core.getDbInstance()
    .prepare("INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)")
    .run("feature_flags", "RADAR_ENABLED", "true");
  radarDb.setRadarOptIn(true);
}

function seedCache(tier: "community" | "live", opts: { generatedAt?: string | null } = {}) {
  radarDb.setRadarCache({
    version: "2026.08.25.1",
    generatedAt: "generatedAt" in opts ? (opts.generatedAt ?? undefined) : GEN_AT,
    tier,
    payload: JSON.stringify(feedPayload(tier)),
    signature: "test-signature-not-verified-on-read",
    fetchedAt: FETCHED_AT,
  });
}

async function getBody(authenticated = false, query = ""): Promise<Record<string, unknown>> {
  const res = await GET(
    new Request(`https://omni.test/api/free-tier/summary${query}`, {
      headers: authenticated ? { Cookie: await authCookieHeader() } : {},
    })
  );
  assert.equal(res.status, 200);
  return (await res.json()) as Record<string, unknown>;
}

function assertBundledCatalog(body: Record<string, unknown>, excludeTosAvoid = false) {
  const totals = computeFreeModelTotals({ excludeTosAvoid });
  assert.equal(body.catalogSource, "baseline");
  assert.equal(body.catalogUpdatedAt, FREE_CATALOG_CURATED_AT);
  assert.equal(body.modelCount, totals.modelCount);
  assert.equal(body.steadyRecurringTokens, totals.steadyRecurringTokens);
  assert.equal(body.gatedRecurringTokens, totals.gatedRecurringTokens);
}

test("legacy feed data stays on disk while anonymous and authenticated readers use the bundle", async (t) => {
  resetState();
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  for (const options of [{ generatedAt: GEN_AT }, { generatedAt: null }]) {
    seedCache("community", options);
    const saved = radarDb.getRadarCache();
    assert.ok(saved);
    const anonymous = await getBody(false);
    assertBundledCatalog(anonymous);
    assert.equal(anonymous.usedThisMonth, null);
    assert.equal(anonymous.remaining, null);
    assertBundledCatalog(await getBody(true));
    assert.deepEqual(radarDb.getRadarCache(), saved);
    assert.equal(radarDb.getRadarSettings().optIn, true);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("the bundled catalog still applies the requested ToS filter", async () => {
  resetState();
  seedCache("live");
  assertBundledCatalog(await getBody(false, "?excludeTosAvoid=1"), true);
});

test("historical Radar model changes are retained without overriding the bundle", async () => {
  resetState();
  seedCache("community");
  const [tombstone, disabled] = FREE_MODEL_BUDGETS;
  assert.equal(radarDb.setRadarModelTombstone(tombstone.provider, tombstone.modelId, true), true);
  radarDb.setRadarLocalModelOverride(disabled.provider, disabled.modelId, { enabled: false });
  const saved = radarDb.listRadarLocalModelState();
  assert.equal(saved.length, 2);

  assertBundledCatalog(await getBody());
  assert.deepEqual(radarDb.listRadarLocalModelState(), saved);
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.RADAR_ENABLED;
});
