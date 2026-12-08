// omni-queue advisory checks and the Gate's admission policy name the same jobs.
//
// A candidate is CI'd by the workflows that run on a push to omni-queue/**, and each one ends in
// an aggregate gate (scripts/quality/admission-verdict.mjs) that ignores the result of the jobs
// config/quality/admission-policy.json marks "advisory". GitHub reports a job that failed under
// `continue-on-error: true` as a check run in `failure` although its workflow run passes, and
// the queue's verdict reads check runs: a job the gate ignores must be in config.advisoryChecks,
// or a pull request the gate accepted turns its batch red and is blamed for it. The other way
// round, a name in advisoryChecks that the gate does not ignore would hide a failure nothing
// else catches, and a name of no job is a dead entry. The two lists cannot drift apart silently:
// this file fails first. The one difference between them is written down here, by name
// (KEPT_DECIDING), and a name in the list must be the name of exactly one job: a second job of
// that name, outside the gates, would have its failure ignored too.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { validateConfig } from "../../../scripts/merge-queue/config.mjs";

const ROOT = new URL("../../../", import.meta.url);
const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, ROOT), "utf8"));
const config = readJson("config/merge-queue/config.json");

test("no advisory check is a check the queue requires, aggregates or classifies without a re-run", () => {
  assert.deepEqual(validateConfig(config).errors, []);
  const decides = [
    ...config.requiredChecks,
    ...config.aggregateChecks,
    ...config.deterministicChecks,
  ];
  assert.deepEqual(
    config.advisoryChecks.filter((name) => decides.includes(name)),
    []
  );
});
