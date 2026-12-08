/** Radar screens default on. Feed downloads and overlays require opt-in. */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ---------------------------------------------------------------------------
// Isolate DB + feature flag state (Radar client resolves flags via DB > env >
// default, so a clean DATA_DIR + no env override exercises the definition
// default exactly like a vanilla install).
// ---------------------------------------------------------------------------

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-radar-inertia-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.STORAGE_ENCRYPTION_KEY = "test-encryption-key-for-radar-inertia-tests-32b!";
process.env.INITIAL_PASSWORD = "radar-inertia-auth-required";
delete process.env.RADAR_ENABLED;

const core = await import("../../src/lib/db/core.ts");
const { clearAllFeatureFlagOverrides } = await import("../../src/lib/db/featureFlags.ts");
const { FREE_MODEL_BUDGETS, computeFreeModelTotals, computePublicFreeHeadline } =
  await import("../../open-sse/config/freeModelCatalog.ts");
const headlineBeforeRadar = computePublicFreeHeadline();
const { getRadarCatalog, baselineToMergedEntries } = await import("../../src/lib/radar/index.ts");
const { syncRadar } = await import("../../src/lib/radar/sync.ts");
const { initRadarSyncScheduler } = await import("../../src/lib/radar/scheduler.ts");

function resetState() {
  core.resetDbInstance();
  try {
    if (fs.existsSync(TEST_DATA_DIR)) {
      fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  } catch {
    // ignore
  }
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  delete process.env.RADAR_ENABLED;
  clearAllFeatureFlagOverrides();
}

test("retired Radar keeps bundled catalog and local summaries available", async (t) => {
  await t.test("legacy sync makes no fetch and boot creates no timer", async () => {
    resetState();

    let fetchCalls = 0;
    const result = await syncRadar({
      fetch: async () => {
        fetchCalls += 1;
        return new Response("");
      },
    });

    assert.deepEqual(result, { status: "disabled" });
    assert.equal(fetchCalls, 0);
    assert.equal(initRadarSyncScheduler(), false);
  });

  await t.test(
    "getRadarCatalog() returns exactly the baseline and skips the hosted cache",
    () => {
      resetState();

      let cacheReadCount = 0;
      const result = getRadarCatalog({
        getCache: () => {
          cacheReadCount += 1;
          throw new Error("cache must not be read without opt-in");
        },
      });

      assert.equal(
        cacheReadCount,
        0,
        "getRadarCatalog() must short-circuit before reading the cache"
      );
      assert.equal(result.meta, null, "meta must be null — no feed is active");
      assert.equal(
        result.entries.length,
        FREE_MODEL_BUDGETS.length,
        "entry count must match the baseline catalog exactly"
      );

      const baselineKeys = new Set(FREE_MODEL_BUDGETS.map((m) => `${m.provider}:${m.modelId}`));
      const resultKeys = new Set(result.entries.map((e) => `${e.provider}:${e.modelId}`));
      assert.deepEqual(
        resultKeys,
        baselineKeys,
        "entries must be exactly the baseline provider:modelId set — no additions, no removals"
      );

      for (const entry of result.entries) {
        assert.equal(
          entry.origin,
          "baseline",
          `entry ${entry.provider}:${entry.modelId} must be origin:baseline`
        );
        assert.equal(
          entry.disabledBy,
          undefined,
          "no entry should carry Radar disabledBy provenance"
        );
      }

      // Cross-check against the explicit baseline converter too — same shape.
      const converted = baselineToMergedEntries(FREE_MODEL_BUDGETS);
      assert.equal(converted.length, result.entries.length);
    }
  );

  await t.test(
    "computeFreeModelTotals() is unchanged with the Radar module imported alongside it",
    () => {
      // Radar é importado no escopo de módulo acima (getRadarCatalog,
      // baselineToMergedEntries). Se o Radar mutasse FREE_MODEL_BUDGETS ou
      // qualquer estado compartilhado do catálogo, os totais deixariam de
      // derivar da fonte — é isso que este teste prova.
      //
      // As asserções comparam os totais contra valores RECOMPUTADOS a partir de
      // FREE_MODEL_BUDGETS, e não contra números cravados: o catálogo cresce a
      // cada release do OmniRoute, e um total fixo quebraria o teste pelo motivo
      // errado (catálogo mudou) em vez do certo (Radar mutou o catálogo).
      const totals = computeFreeModelTotals();

      const esperadoModelCount = FREE_MODEL_BUDGETS.length;
      const esperadoPoolCount = new Set(
        FREE_MODEL_BUDGETS.filter((m) => m.poolKey).map((m) => m.poolKey)
      ).size;

      assert.equal(
        totals.modelCount,
        esperadoModelCount,
        "modelCount deve derivar de FREE_MODEL_BUDGETS.length"
      );
      assert.ok(
        totals.poolCount > 0 && totals.poolCount <= esperadoPoolCount,
        `poolCount (${totals.poolCount}) deve derivar dos pools de FREE_MODEL_BUDGETS (<= ${esperadoPoolCount})`
      );
      assert.ok(
        totals.steadyRecurringTokens > 0,
        "steadyRecurringTokens deve ser positivo (catálogo populado)"
      );
      assert.ok(
        totals.steadyWithRecurringCreditsTokens >= totals.steadyRecurringTokens,
        "créditos recorrentes só somam ao total steady"
      );
      assert.ok(
        totals.firstMonthRealisticTokens >= totals.steadyWithRecurringCreditsTokens,
        "o primeiro mês inclui os créditos de signup, logo é >= o steady"
      );
      assert.match(
        totals.headline,
        /free tokens\/month/,
        "headline deve descrever a capacidade mensal"
      );

      // Reading the catalog before opt-in leaves both headline calculations unchanged.
      getRadarCatalog();
      const totalsAfter = computeFreeModelTotals();
      assert.deepEqual(
        totalsAfter,
        totals,
        "computeFreeModelTotals() must be idempotent across a getRadarCatalog() call"
      );
      assert.deepEqual(computePublicFreeHeadline(), headlineBeforeRadar);
    }
  );
});

test.after(() => {
  core.resetDbInstance();
  delete process.env.RADAR_ENABLED;
  try {
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // ignore
  }
});
