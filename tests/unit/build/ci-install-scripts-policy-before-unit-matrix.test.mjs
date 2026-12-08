import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { evaluateAdmission } from "../../../scripts/quality/admission-verdict.mjs";

// 2026-11-29 → 2026-12-06: a lockfile whose install-script packages differed from
// config/quality/npm-install-scripts.json failed all 16 unit shards in prepare-unit-storage, after
// their npm ci (192 shard jobs, 12 PR runs, ~493 runner minutes). The policy check now runs once,
// in a light job the shard matrix waits for.

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const policy = JSON.parse(readFileSync(join(ROOT, "config/quality/admission-policy.json"), "utf8"));
const JOB = "install-scripts-policy";

const context = {
  event: "pull_request",
  sha: "a".repeat(40),
  runId: "1",
  runAttempt: "1",
  draft: false,
};
function needsWith(outputs, patch) {
  const needs = Object.fromEntries(
    Object.keys(policy.profiles.ci.jobs).map((id) => [
      id,
      {
        result: "success",
        ...(id === "changes" ? { outputs: { e2eSurface: "false", ...outputs } } : {}),
      },
    ])
  );
  for (const [id, result] of Object.entries(patch)) needs[id].result = result;
  return needs;
}
const errorsAbout = (needs) =>
  evaluateAdmission(policy, "ci", context, needs).errors.filter((e) => e.startsWith(`${JOB}:`));

test("a pull request without code skips the policy job and Gate / CI accepts the skip", () => {
  const docsOnly = {
    code: "false",
    docs: "true",
    i18n: "false",
    workflow: "false",
    testsOnly: "false",
  };
  assert.deepEqual(
    errorsAbout(needsWith(docsOnly, { [JOB]: "skipped", "test-unit": "skipped" })),
    []
  );
  // Not applicable is not a free pass for a broken run: a failure still reaches the gate.
  assert.deepEqual(errorsAbout(needsWith(docsOnly, { [JOB]: "failure" })), [
    `${JOB}: non-applicable job reported failure`,
  ]);
});

test("a pull request with code needs the policy job green", () => {
  const code = {
    code: "true",
    docs: "false",
    i18n: "false",
    workflow: "false",
    testsOnly: "false",
  };
  assert.deepEqual(errorsAbout(needsWith(code, {})), []);
  for (const result of ["failure", "skipped", "cancelled"]) {
    assert.deepEqual(errorsAbout(needsWith(code, { [JOB]: result, "test-unit": "skipped" })), [
      `${JOB}: required result is ${result}`,
    ]);
  }
});
