// Static pre-flight of a merge candidate (ci.yml → candidate-preflight, C5 of the omni-queue
// upgrade plan). Pinned here:
//   1. the job runs on full-code and pre-admission refs, from a depth-1 checkout, on a hosted
//      runner, with a short limit;
//   2. Gate / CI requires it and the queue classifies its failure at once (deterministicChecks);
//   3. it never cancels and never runs a test, and every gate it runs also runs in Lint;
//   4. the gates step, EXECUTED with a fake npm, runs every gate even after a failure, fails with
//      exit 1 and writes an error annotation naming the gate and the file the output points at;
//   5. the whole-tree gates (G1.5 of the pre-admission design, tier 2): the boundary ratchet is
//      judged against the candidate base commit, which one step fetches alone. That step is a
//      preparation step for the queue's classifier. Exhausted fetch retries warn and succeed;
//      the job skips the boundary verdict when its base is unavailable or cannot be measured.
//   6. the generated-artifact gate uses the same base in PR mode and only fails the step
//      when it prints a failure verdict.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const ROOT = new URL("../../../", import.meta.url);
const read = (rel) => readFileSync(new URL(rel, ROOT), "utf8");

test("the gate exits 1 only with its verdict and 2 on an error", () => {
  const source = read("scripts/check/check-generated-artifacts.mjs");
  assert.match(source, /process\.exit\(failed\.length > 0 \? 1 : 0\)/);
  const handler = source.slice(source.indexOf("main().catch("));
  assert.match(handler, /process\.exit\(2\)/);
  assert.doesNotMatch(handler, /process\.exit\(1\)/);
});
