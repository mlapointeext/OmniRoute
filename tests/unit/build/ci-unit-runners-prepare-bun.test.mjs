import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The unit suite spawns the lockfile-pinned Bun: tests/unit/repo-checks-isolate-datadir.test.ts
// runs node_modules/.bin/bun on check scripts. npm-ci-retry installs with --ignore-scripts, which
// leaves Bun's placeholder ("Bun's postinstall script was not run") unless the install prepares
// the ci-bun-gates profile. Doc-pinned Tests (PR #21825, 2026-12-01) and the nightly Node compat
// shards installed without it, so those 4 tests failed there on every run.

const root = new URL("../../../", import.meta.url);
const read = (file) => readFileSync(fileURLToPath(new URL(file, root)), "utf8");

test("the reason holds: a unit test spawns the lockfile-pinned Bun", () => {
  const source = read("tests/unit/repo-checks-isolate-datadir.test.ts");
  assert.match(source, /path\.join\(REPO_ROOT, "node_modules", "\.bin", "bun"\)/);
});
