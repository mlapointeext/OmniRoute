import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("retired Radar cannot be re-enabled by a saved opt-in, override, or environment flag", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "omniroute-retired-radar-"));
  process.env.DATA_DIR = data;
  process.env.RADAR_ENABLED = "true";
  const { getDbInstance, resetDbInstance } = await import("../../src/lib/db/core.ts");
  t.after(async () => {
    resetDbInstance();
    await rm(data, { recursive: true, force: true });
  });

  const { getRadarSettings, setRadarOptIn } = await import("../../src/lib/db/radar.ts");
  const { getFeatureFlagOverride, setFeatureFlagOverride } = await import("../../src/lib/db/featureFlags.ts");
  const { isFeatureFlagEnabled, resolveAllFeatureFlags } =
    await import("../../src/shared/utils/featureFlags.ts");
  setRadarOptIn(true);
  getDbInstance()
    .prepare("INSERT OR REPLACE INTO key_value (namespace, key, value) VALUES (?, ?, ?)")
    .run("feature_flags", "RADAR_ENABLED", "true");
  assert.equal(getFeatureFlagOverride("RADAR_ENABLED"), "true");
  assert.throws(() => setFeatureFlagOverride("RADAR_ENABLED", "true"), /Unknown feature flag key/);

  assert.equal(isFeatureFlagEnabled("RADAR_ENABLED"), false);
  assert.ok(!resolveAllFeatureFlags().some(({ key }) => key === "RADAR_ENABLED"));

  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  const routes = [
    ["GET", "catalog"],
    ["GET", "intel"],
    ["POST", "intel/sync"],
    ["GET", "local-model-state"],
    ["PATCH", "local-model-state"],
    ["PUT", "local-model-state"],
    ["DELETE", "local-model-state"],
    ["GET", "offers"],
    ["POST", "offers/sync"],
    ["POST", "promotions/[id]/feedback"],
    ["GET", "promotions"],
    ["POST", "promotions/sync"],
    ["GET", "referrals"],
    ["GET", "settings"],
    ["POST", "settings"],
    ["POST", "star/poll"],
    ["POST", "star/recheck"],
    ["DELETE", "star"],
    ["POST", "star/start"],
    ["GET", "status"],
    ["POST", "sync"],
    ["POST", "sync-all"],
  ] as const;
  for (const [method, path] of routes) {
    const handlers = await import(`../../src/app/api/radar/${path}/route.ts`);
    const request = new Request(`http://localhost/api/radar/${path.replace("[id]", "fixture")}`, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(method === "GET" ? {} : { body: "{}" }),
    });
    const result = await handlers[method](request, { params: Promise.resolve({ id: "fixture" }) });
    assert.equal(result.status, 404, `${method} ${path}`);
    assert.doesNotMatch(await result.text(), /fixture|TypeError|stack|radar\.omniroute/i);
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(getRadarSettings().optIn, true, "existing settings remain stored");
});
