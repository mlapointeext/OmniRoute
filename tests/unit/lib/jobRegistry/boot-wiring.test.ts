/** The job registry starts its first ticks after the local boot steps finish. */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relativePath), "utf8");
}

test("runtime boot has no managed Cloud Sync initialization", () => {
  const source = readSource("src/lib/initCloudSync.ts");
  assert.doesNotMatch(source, /initializeCloudSync|cloudSyncScheduler/);
});

test("runtime boot initializes local settings and registers jobs before their first tick", () => {
  const source = readSource("src/lib/initCloudSync.ts");
  const startAll = source.search(/await\s+registry\.startAll\(/);
  assert.notEqual(startAll, -1, "start registered jobs");

  for (const step of [
    /await\s+backfillVolcPlanAutoSync\(/,
    /startModelSyncScheduler\(/,
    /startModelHealthCheckScheduler\(/,
    /registerBudgetResetJob\(registry\)/,
    /registerTokenHealthCheck\(registry\)/,
    /registerLogExportJob\(registry\)/,
  ]) {
    const position = source.search(step);
    assert.ok(position !== -1 && position < startAll, `${step} must run before startAll()`);
  }
});
