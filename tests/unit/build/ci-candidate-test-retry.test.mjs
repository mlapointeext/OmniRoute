// Wiring of the candidate-only second run of failed unit tests
// (scripts/ci/run-tests-with-retry.mjs): which event turns it on, and that the script it
// wraps still runs what it ran before.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const scripts = JSON.parse(read("package.json")).scripts;
const { splitTestCommand } = await import(
  pathToFileURL(join(ROOT, "scripts/ci/run-tests-with-retry.mjs")).href
);
const WRAPPER = "node scripts/ci/run-tests-with-retry.mjs ";
const SHARD = " --test-shard=$TEST_SHARD";

test("test:integration:ci does not go through the retry script", () => {
  assert.ok(!scripts["test:integration:ci"].includes("run-tests-with-retry"));
  assert.equal(scripts["test:integration:ci"].replace(SHARD, ""), scripts["test:integration"]);
});

const UNIT = "test:unit:ci:shard";
const unsharded = scripts["test:unit:ci"].replace(
  "npm run test:unit:serial",
  scripts["test:unit:serial"]
);

test(UNIT + " runs each invocation through the retry script, otherwise unchanged", () => {
  const invocations = scripts[UNIT].split(" && ");
  assert.equal(invocations.length, unsharded.split(" && ").length);
  for (const invocation of invocations) {
    assert.ok(invocation.startsWith(WRAPPER + "node scripts/dev/with-env.mjs "), invocation);
    assert.equal(invocation.split(WRAPPER).length, 2, "wrapped once");
    assert.equal(invocation.split(SHARD).length, 2, "sharded once");
  }
  // The invocations are chained by && and nothing else. The retry script exits with the
  // first run's code, so a failed invocation ends the step: one second run per step at most.
  assert.ok(!/;|\|\||&&\s*&&|[^&]&[^&]/.test(scripts[UNIT]));
  // Without the wrapper and the shard, the command is the one the unsharded script runs.
  assert.equal(scripts[UNIT].replaceAll(WRAPPER, "").replaceAll(SHARD, ""), unsharded);
});

test(UNIT + " is a command the retry script can run a second time", () => {
  for (const invocation of scripts[UNIT].split(" && ")) {
    // These commands have no quoted space: sh splits them at spaces and drops the quotes.
    const argv = invocation
      .slice(WRAPPER.length)
      .split(" ")
      .map((word) => word.replaceAll('"', "").replace("$TEST_SHARD", "3/8"));
    const split = splitTestCommand(argv);
    assert.ok(split, invocation);
    assert.ok(split.command.includes("--test-shard=3/8"));
    assert.ok(!split.retryCommand.includes("--test-shard=3/8"));
    assert.equal(split.retryCommand.length, split.command.length - 1);
    assert.ok(split.patterns.length > 0);
    assert.ok(split.patterns.every((pattern) => pattern.startsWith("tests/")));
  }
});
