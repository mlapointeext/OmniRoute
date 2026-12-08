// The metric ratchet of config/quality/quality-baseline.json is split between two ci.yml jobs so
// the Quality Ratchet job leaves the critical path:
//   - test-coverage ("Coverage") judges `--only coverage.` right after it builds the merged
//     report, strict (a missing coverage metric fails);
//   - quality-gate ("Quality Ratchet") judges `--except coverage.` and no longer waits for it.
// Every baseline metric must be judged by exactly one of the two.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { metricSelected, parseMetricFilter } from "../../../scripts/quality/lib/metric-filter.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const COLLECT = "scripts/quality/collect-metrics.mjs";

// ───────────────────────────── the filter itself ─────────────────────────────

test("parseMetricFilter reads --only / --except and refuses an ambiguous filter", () => {
  assert.deepEqual(parseMetricFilter(["node", "x.mjs"]), { only: null, except: null });
  assert.deepEqual(parseMetricFilter(["--only", "coverage."]), { only: "coverage.", except: null });
  assert.deepEqual(parseMetricFilter(["--allow-missing", "--except", "coverage."]), {
    only: null,
    except: "coverage.",
  });
  for (const argv of [
    ["--only"],
    ["--only", "--require-tighten"],
    ["--except", ""],
    ["--only", "a", "--except", "b"],
    ["--except", "a", "--except", "b"],
  ]) {
    assert.throws(() => parseMetricFilter(argv), /--only|--except/, argv.join(" "));
  }
});

test("metricSelected matches the start of the metric name", () => {
  const only = parseMetricFilter(["--only", "coverage."]);
  const except = parseMetricFilter(["--except", "coverage."]);
  const none = parseMetricFilter([]);
  for (const [key, inSlice] of [
    ["coverage.lines", true],
    ["coverage.chatCore.lines", true],
    ["openapiCoverage.pct", false],
    ["i18nUiCoverage.pct", false],
    ["eslintWarnings", false],
  ]) {
    assert.equal(metricSelected(key, only), inSlice, `--only: ${key}`);
    assert.equal(metricSelected(key, except), !inSlice, `--except: ${key}`);
    assert.equal(metricSelected(key, none), true, `no filter: ${key}`);
  }
});

// ───────────────────────────── collect-metrics.mjs ─────────────────────────────

/** A directory with a merged coverage summary and NO ESLint binary: a lint walk would throw. */
function coverageOnlyTree(t) {
  const dir = mkdtempSync(join(tmpdir(), "collect-coverage-only-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "coverage"), { recursive: true });
  mkdirSync(join(dir, "config/quality"), { recursive: true });
  const pct = (value) => ({ pct: value });
  writeFileSync(
    join(dir, "coverage/coverage-summary.json"),
    JSON.stringify({
      total: { statements: pct(71), lines: pct(72), functions: pct(73), branches: pct(74) },
      [join(dir, "open-sse/handlers/chatCore.ts")]: { lines: pct(65) },
    })
  );
  const collect = (args, env = {}) =>
    spawnSync(process.execPath, [join(root, COLLECT), ...args], {
      cwd: dir,
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, ESLINT_RESULTS_JSON: "", ...env },
    });
  const metrics = () =>
    JSON.parse(readFileSync(join(dir, "config/quality/quality-metrics.json"), "utf8"));
  return { dir, collect, metrics };
}

test("collect --only coverage. reads the merged report and never runs ESLint", (t) => {
  const tree = coverageOnlyTree(t);
  // Control: the unfiltered collect needs ESLint, which this tree does not have.
  assert.notEqual(tree.collect([]).status, 0);
  const result = tree.collect(["--only", "coverage."]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(tree.metrics(), {
    "coverage.statements": 71,
    "coverage.lines": 72,
    "coverage.functions": 73,
    "coverage.branches": 74,
    "coverage.chatCore.lines": 65,
  });
});

test("collect --except coverage. leaves the coverage metrics to the other job", (t) => {
  const tree = coverageOnlyTree(t);
  writeFileSync(
    join(tree.dir, "eslint.json"),
    JSON.stringify([{ filePath: "/repo/source.ts", errorCount: 0, warningCount: 2 }])
  );
  const result = tree.collect(["--except", "coverage."], { ESLINT_RESULTS_JSON: "eslint.json" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(tree.metrics(), { eslintWarnings: 2, eslintErrors: 0 });
});

test("collect refuses a malformed filter instead of collecting everything", (t) => {
  const tree = coverageOnlyTree(t);
  const result = tree.collect(["--only"]);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /--only/);
});
