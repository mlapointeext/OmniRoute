// omni-queue WP5: the queue's own workflow (omni-queue.yml) and the candidate profile of
// ci.yml / quality.yml on `push` to omni-queue/**, plus the guarantee that no deploy or
// publication workflow ever fires for a candidate ref.
//
// Guards are EVALUATED, not string-matched: a small GitHub Actions expression evaluator (value
// semantics of && / ||, loose ==, case-insensitive startsWith, fromJSON) runs every `if:` and
// `runs-on:` against concrete event contexts. It never executes workflow text as code.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { candidateRef } from "../../../scripts/merge-queue/contracts.mjs";

const ROOT = new URL("../../../", import.meta.url);

const CANDIDATE_SHA = "0123456789ab".padEnd(40, "d");
const CANDIDATE_BRANCH = candidateRef("release/v3.8.54", "b1", CANDIDATE_SHA);
const CANDIDATE_REF = `refs/heads/${CANDIDATE_BRANCH}`;
const BASE_SHA = "b".repeat(40);

// ───────────────────────────── expression evaluator ─────────────────────────────

const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const truthy = (v) => !(v === false || v === 0 || v === "" || v === null || Number.isNaN(v));
const toNumber = (v) => {
  if (v === null) return 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return v;
  if (typeof v === "string") return v.trim() === "" ? 0 : Number(v);
  return Number.NaN;
};
function looseEqual(a, b) {
  if (typeof a === "string" && typeof b === "string") return a.toLowerCase() === b.toLowerCase();
  if (typeof a === typeof b) return a === b;
  return toNumber(a) === toNumber(b);
}

function tokenize(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i++;
    } else if (ch === "'") {
      let value = "";
      i++;
      for (;;) {
        assert.ok(i < text.length, `unterminated string in: ${text}`);
        if (text[i] === "'" && text[i + 1] === "'") {
          value += "'";
          i += 2;
        } else if (text[i] === "'") {
          i++;
          break;
        } else value += text[i++];
      }
      tokens.push({ type: "str", value });
    } else if (/[0-9]/.test(ch)) {
      const m = /^[0-9]+(?:\.[0-9]+)?/.exec(text.slice(i));
      tokens.push({ type: "num", value: Number(m[0]) });
      i += m[0].length;
    } else if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(text.slice(i));
      tokens.push({ type: "id", value: m[0] });
      i += m[0].length;
    } else {
      const two = text.slice(i, i + 2);
      if (["==", "!=", "<=", ">=", "&&", "||"].includes(two)) {
        tokens.push({ type: "op", value: two });
        i += 2;
      } else if ("!<>().,[]*".includes(ch)) {
        tokens.push({ type: "op", value: ch });
        i++;
      } else assert.fail(`unsupported character ${JSON.stringify(ch)} in: ${text}`);
    }
  }
  return tokens;
}

function parse(text) {
  const tokens = tokenize(text);
  let pos = 0;
  const peek = () => tokens[pos];
  const isOp = (v) => peek()?.type === "op" && peek().value === v;
  const expect = (v) => {
    assert.ok(isOp(v), `expected ${v} in: ${text}`);
    pos++;
  };
  function primary() {
    const t = tokens[pos++];
    assert.ok(t, `unexpected end of: ${text}`);
    if (t.type === "op" && t.value === "!") return { k: "not", e: primary() };
    if (t.type === "op" && t.value === "(") {
      const e = or();
      expect(")");
      return postfix(e);
    }
    if (t.type === "str" || t.type === "num") return { k: "lit", v: t.value };
    assert.equal(t.type, "id", `unexpected token ${t.value} in: ${text}`);
    if (t.value === "true" || t.value === "false") return { k: "lit", v: t.value === "true" };
    if (t.value === "null") return { k: "lit", v: null };
    if (isOp("(")) {
      pos++;
      const args = [];
      while (!isOp(")")) {
        args.push(or());
        if (isOp(",")) pos++;
      }
      expect(")");
      return postfix({ k: "call", name: t.value, args });
    }
    return postfix({ k: "ctx", name: t.value });
  }
  function postfix(node) {
    let e = node;
    for (;;) {
      if (isOp(".")) {
        pos++;
        const t = tokens[pos++];
        assert.ok(t && (t.type === "id" || (t.type === "op" && t.value === "*")), text);
        e = { k: "prop", e, key: { k: "lit", v: t.value } };
      } else if (isOp("[")) {
        pos++;
        const key = or();
        expect("]");
        e = { k: "prop", e, key };
      } else return e;
    }
  }
  function comparison() {
    let left = primary();
    while (peek()?.type === "op" && ["==", "!=", "<", ">", "<=", ">="].includes(peek().value)) {
      const op = tokens[pos++].value;
      left = { k: "cmp", op, a: left, b: primary() };
    }
    return left;
  }
  function and() {
    let left = comparison();
    while (isOp("&&")) {
      pos++;
      left = { k: "and", a: left, b: comparison() };
    }
    return left;
  }
  function or() {
    let left = and();
    while (isOp("||")) {
      pos++;
      left = { k: "or", a: left, b: and() };
    }
    return left;
  }
  const ast = or();
  assert.equal(pos, tokens.length, `trailing tokens in: ${text}`);
  return ast;
}

// Object filter (`labels.*.name`): `.*` selects every element, the next key maps over them.
const FILTERED = Symbol("object filter");
const filtered = (values) => Object.assign(values, { [FILTERED]: true });

const FUNCTIONS = {
  startsWith: (a, b) =>
    String(a ?? "")
      .toLowerCase()
      .startsWith(String(b ?? "").toLowerCase()),
  endsWith: (a, b) =>
    String(a ?? "")
      .toLowerCase()
      .endsWith(String(b ?? "").toLowerCase()),
  contains: (a, b) =>
    Array.isArray(a)
      ? a.some((x) => looseEqual(x, b))
      : String(a ?? "")
          .toLowerCase()
          .includes(String(b ?? "").toLowerCase()),
  format: (fmt, ...args) => String(fmt).replace(/\{(\d+)\}/g, (_, n) => String(args[n] ?? "")),
  fromJSON: (s) => JSON.parse(String(s)),
  toJSON: (v) => JSON.stringify(v),
  hashFiles: () => "",
};

/**
 * The key of `obj` named `key`, compared as GitHub compares property names (case-insensitively),
 * or null. An exact match first (a Proxy context answers any name).
 */
function keyOf(obj, key) {
  if (typeof key !== "string") return key in obj ? key : null;
  if (key in obj) return key;
  const lower = key.toLowerCase();
  return Object.keys(obj).find((k) => k.toLowerCase() === lower) ?? null;
}

function evaluate(node, ctx) {
  switch (node.k) {
    case "lit":
      return node.v;
    case "not":
      return !truthy(evaluate(node.e, ctx));
    case "and": {
      const a = evaluate(node.a, ctx);
      return truthy(a) ? evaluate(node.b, ctx) : a;
    }
    case "or": {
      const a = evaluate(node.a, ctx);
      return truthy(a) ? a : evaluate(node.b, ctx);
    }
    case "cmp": {
      const a = evaluate(node.a, ctx);
      const b = evaluate(node.b, ctx);
      if (node.op === "==") return looseEqual(a, b);
      if (node.op === "!=") return !looseEqual(a, b);
      const [x, y] = [toNumber(a), toNumber(b)];
      return { "<": x < y, ">": x > y, "<=": x <= y, ">=": x >= y }[node.op];
    }
    case "ctx": {
      const root = keyOf(ctx, node.name);
      assert.ok(root !== null, `unknown context root: ${node.name}`);
      return ctx[root];
    }
    case "prop": {
      const obj = evaluate(node.e, ctx);
      const key = evaluate(node.key, ctx);
      if (obj === null || typeof obj !== "object") return null;
      if (key === "*") return filtered(Array.isArray(obj) ? [...obj] : Object.values(obj));
      if (obj[FILTERED]) {
        return filtered(
          obj.filter((x) => isRecord(x) && keyOf(x, key) !== null).map((x) => x[keyOf(x, key)])
        );
      }
      const own = keyOf(obj, key);
      return own === null ? null : (obj[own] ?? null);
    }
    case "call": {
      if (node.name === "always") return true;
      if (node.name === "cancelled") return ctx.__cancelled ?? false;
      if (node.name === "failure") return false;
      if (node.name === "success") return ctx.__success ?? true;
      assert.ok(Object.hasOwn(FUNCTIONS, node.name), `unsupported function ${node.name}`);
      return FUNCTIONS[node.name](...node.args.map((a) => evaluate(a, ctx)));
    }
    default:
      throw new Error(`bad node ${node.k}`);
  }
}

/** Value of a workflow field: `${{ expr }}` alone → value; mixed text → string; else literal. */
function render(value, ctx) {
  if (typeof value !== "string") return value;
  const whole = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(value);
  if (whole && !whole[1].includes("}}")) return evaluate(parse(whole[1]), ctx);
  return value.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, e) => String(evaluate(parse(e), ctx) ?? ""));
}

/** An `if:` is an expression with or without the `${{ }}` wrapper. */
function condition(expr, ctx) {
  if (expr === undefined) return true;
  if (typeof expr === "boolean") return expr;
  const text = String(expr).trim();
  return truthy(text.includes("${{") ? render(text, ctx) : evaluate(parse(text), ctx));
}

const STATUS_FN = /\b(always|cancelled|failure|success)\(\)/;

/** Whether a job runs, given every dependency's own scheduling (dependencies succeed). */
function scheduledJobs(wf, ctx) {
  const memo = new Map();
  const visit = (id) => {
    if (memo.has(id)) return memo.get(id);
    const job = wf.jobs[id];
    assert.ok(job, `unknown job ${id}`);
    const needs = [job.needs ?? []].flat();
    // Visit every dependency first (no short-circuit): each needs.<dep>.result is independent.
    const depsOk = needs.map(visit).every(Boolean);
    const needsCtx = Object.fromEntries(
      needs.map((dep) => [
        dep,
        { result: memo.get(dep) ? "success" : "skipped", outputs: ctx.__outputs?.[dep] ?? {} },
      ])
    );
    const jobCtx = { ...ctx, needs: needsCtx, __success: depsOk };
    const runs = STATUS_FN.test(String(job.if ?? ""))
      ? condition(job.if, jobCtx)
      : depsOk && condition(job.if, jobCtx);
    memo.set(id, runs);
    return runs;
  };
  return Object.fromEntries(Object.keys(wf.jobs).map((id) => [id, visit(id)]));
}

const anyVar = (value) =>
  new Proxy(
    {},
    { has: () => true, get: (_, key) => (typeof key === "string" ? value : undefined) }
  );
const anyStep = new Proxy(
  {},
  {
    has: () => true,
    get: () => ({ outputs: {}, outcome: "success", conclusion: "success" }),
  }
);

/** Context of a push (or dispatch) on `ref`, every repository variable switched ON. */
function pushContext(ref, { eventName = "push", vars = anyVar("true") } = {}) {
  return {
    github: {
      event_name: eventName,
      ref,
      ref_name: ref.replace(/^refs\/heads\//, ""),
      head_ref: "",
      base_ref: "",
      sha: CANDIDATE_SHA,
      repository: "cheaper-inference/OmniRoute",
      repository_owner: "cheaper-inference",
      run_id: "42",
      run_attempt: "1",
      workflow: "CI",
      action: "",
      token: "***",
      event: {
        ref,
        before: "0".repeat(40),
        after: CANDIDATE_SHA,
        repository: {
          id: 1157102282,
          full_name: "cheaper-inference/OmniRoute",
          default_branch: "release/v3.8.54",
        },
      },
    },
    vars,
    secrets: anyVar("***"),
    env: {},
    inputs: {},
    matrix: {},
    steps: anyStep,
    runner: { os: "Linux", temp: "/tmp" },
    // `changes` on a non-PR event: every lane on (scripts/quality/classify-pr-changes.mjs is
    // only consulted for pull_request).
    __outputs: {
      changes: {
        code: "true",
        docs: "true",
        i18n: "true",
        workflow: "true",
        testsOnly: "false",
        queueCandidate: "false",
        candidateBase: ref.startsWith("refs/heads/omni-queue/") ? BASE_SHA : "",
        candidateSource: ref.startsWith("refs/heads/omni-queue/") ? "trailer" : "",
        // PREFLIGHT=false is what candidate-base.mjs prints for a batch or a base-check ref; a
        // preflight ref is preflightContext().
        preflight: ref.startsWith("refs/heads/omni-queue/") ? "false" : "",
        domains: "build,catalog,cli,core,db,docs,i18n,provider,routing,tests,ui,workflow",
      },
    },
  };
}

test("the evaluator follows GitHub semantics on the constructs the guards use", () => {
  const ctx = pushContext(CANDIDATE_REF);
  assert.equal(render("${{ startsWith(github.ref, 'refs/heads/OMNI-queue/') }}", ctx), true);
  assert.equal(render("${{ github.event.pull_request.base.sha || 'x' }}", ctx), "x");
  assert.equal(render("${{ null == '' }}", ctx), true);
  assert.equal(render("${{ 'a' && 'b' }}", ctx), "b");
  assert.deepEqual(
    render(
      `\${{ (vars.X == 'true') && fromJSON('["self-hosted","omni-build"]') || 'ubuntu-latest' }}`,
      ctx
    ),
    ["self-hosted", "omni-build"]
  );
  assert.equal(
    render("x-${{ github.ref == 'refs/heads/main' && 'main' || 'other' }}", ctx),
    "x-other"
  );
  assert.equal(condition("github.event.action == 'labeled' || 'it''s'", ctx), true);
  // Object filter + contains(): an exact (case-insensitive) element match, never a substring.
  const labelled = {
    github: { event: { pull_request: { labels: [{ name: "A" }, { name: "bc" }] } } },
  };
  const has = (name) =>
    condition(`contains(github.event.pull_request.labels.*.name, '${name}')`, labelled);
  assert.deepEqual([has("a"), has("bc"), has("b"), has("")], [true, true, false, false]);
  assert.equal(condition("contains(github.event.pull_request.labels.*.name, 'a')", ctx), false);
  assert.throws(() => condition("unknownroot.value", ctx), /unknown context root/);
  assert.throws(() => condition("github.ref ~ 'x'", ctx), /unsupported character/);
});

test("scheduledJobs reads every dependency's own result, not the first falsy one", () => {
  // GitHub evaluates each needs.<dep>.result independently: a skipped `a` listed before `b` must
  // not hide that `b` ran from a status-function job that reads it. `c` comes first so that `b`
  // is not memoized yet when `c` is evaluated.
  const wf = {
    jobs: {
      c: { needs: ["a", "b"], if: "${{ always() && needs.b.result == 'success' }}" },
      d: { needs: ["a", "b"] },
      a: { if: "false" },
      b: {},
    },
  };
  const scheduled = scheduledJobs(wf, pushContext("refs/heads/main"));
  assert.deepEqual(scheduled, { c: true, d: false, a: false, b: true });
});

// ───────────────────────────── branch filters ─────────────────────────────

/** GitHub filter-pattern glob: `*` (no slash), `**` (anything), `?`/`+` quantifiers, `[]`. */
function ghGlobToRegExp(pattern) {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*" && pattern[i + 1] === "*") {
      re += ".*";
      i++;
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?" || ch === "+") re += ch;
    else if (ch === "[") {
      const end = pattern.indexOf("]", i);
      re += pattern.slice(i, end + 1);
      i = end;
    } else re += ch.replace(/[.^${}()|\\/]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** branches / branches-ignore of one trigger, against one branch name. */
function branchFilterMatches(spec, branch) {
  if (Array.isArray(spec?.branches)) {
    let matched = false;
    for (const raw of spec.branches) {
      const negated = String(raw).startsWith("!");
      if (ghGlobToRegExp(String(raw).slice(negated ? 1 : 0)).test(branch)) matched = !negated;
    }
    return matched;
  }
  if (Array.isArray(spec?.["branches-ignore"])) {
    return !spec["branches-ignore"].some((p) => ghGlobToRegExp(String(p)).test(branch));
  }
  return true;
}

function triggers(wf) {
  const on = wf.on ?? wf[true];
  if (typeof on === "string") return { [on]: null };
  if (Array.isArray(on)) return Object.fromEntries(on.map((e) => [e, null]));
  return on ?? {};
}

function pushFires(wf, branch) {
  const on = triggers(wf);
  if (!Object.hasOwn(on, "push")) return false;
  const spec = on.push ?? {};
  const branchFilter = "branches" in spec || "branches-ignore" in spec;
  // Only tags/tags-ignore defined → branch pushes never trigger (GitHub docs).
  if (!branchFilter) return !("tags" in spec || "tags-ignore" in spec);
  return branchFilterMatches(spec, branch);
}

test("branch-filter globs follow GitHub's cheat sheet", () => {
  assert.ok(ghGlobToRegExp("omni-queue/**").test(CANDIDATE_BRANCH));
  assert.ok(!ghGlobToRegExp("release/**").test(CANDIDATE_BRANCH));
  assert.ok(!ghGlobToRegExp("release/v*").test(CANDIDATE_BRANCH));
  assert.ok(!ghGlobToRegExp("omni-queue/*").test(CANDIDATE_BRANCH), "* stops at a slash");
  assert.ok(ghGlobToRegExp("release/v*").test("release/v3.8.54"));
  assert.ok(!branchFilterMatches({ branches: ["**", "!omni-queue/**"] }, CANDIDATE_BRANCH));
  assert.ok(
    branchFilterMatches({ branches: ["**", "!omni-queue/**", "omni-queue/x/**"] }, "omni-queue/x/y")
  );
  assert.ok(!branchFilterMatches({ "branches-ignore": ["omni-queue/**"] }, CANDIDATE_BRANCH));
  assert.ok(
    pushFires({ on: { push: { paths: ["src/**"] } } }, CANDIDATE_BRANCH),
    "no branch filter"
  );
  assert.ok(!pushFires({ on: { push: { tags: ["v*"] } } }, CANDIDATE_BRANCH), "tags only");
});

function writeFake(dir, name, body) {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

// Git's location variables (the ruled list plus the ones scripts/merge-queue/compose.mjs clears):
// set by git around a hook, they would aim any git call of a fixture at the caller's repository.
const GIT_LOCATION_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_CEILING_DIRECTORIES",
  "GIT_QUARANTINE_PATH",
  "GIT_SHALLOW_FILE",
  "GIT_GRAFT_FILE",
  "GIT_REPLACE_REF_BASE",
];
// Configuration git reads from the environment besides its files: `-c` pairs passed down by a
// caller (GIT_CONFIG_COUNT with GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n, GIT_CONFIG_PARAMETERS) and
// the template directory of `git init` (hooks): a hook or a signing key there would run inside a
// fixture (T13-f).
const GIT_CONFIG_ENV_RE = /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$|^GIT_TEMPLATE_DIR$/;
/**
 * The environment of every real git call of a fixture: no inherited location, no user config, no
 * configuration or template passed down through the environment.
 */
const PROBE_GIT_ENV = () => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith("GITHUB_") &&
        !GIT_LOCATION_VARS.includes(key) &&
        !GIT_CONFIG_ENV_RE.test(key)
    )
  ),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "probe",
  GIT_AUTHOR_EMAIL: "probe@example.invalid",
  GIT_COMMITTER_NAME: "probe",
  GIT_COMMITTER_EMAIL: "probe@example.invalid",
});

/** check-test-masking.mjs in a throwaway repository whose head drops one assert of its base. */
function maskingProbe(t) {
  const dir = mkdtempSync(join(tmpdir(), "omni-queue-masking-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // One environment for the git calls and the script: the probe's own repository, named
  // explicitly, whatever GIT_* location the caller (a git hook) left in process.env.
  const env = { ...PROBE_GIT_ENV(), GIT_DIR: join(dir, ".git"), GIT_WORK_TREE: dir };
  // No hook and no signing, whatever the caller's configuration says (T13-f).
  const git = (...args) => {
    const res = spawnSync(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-C", dir, ...args],
      { cwd: dir, encoding: "utf8", env }
    );
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-q");
  writeFileSync(join(dir, "a.test.ts"), "assert.ok(a);\nassert.ok(b);\n");
  git("add", "a.test.ts");
  git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "a.test.ts"), "assert.ok(a);\n");
  git("commit", "-q", "-am", "head");
  const script = new URL("scripts/check/check-test-masking.mjs", ROOT).pathname;
  const run = (extra) =>
    spawnSync(process.execPath, [script], {
      cwd: dir,
      encoding: "utf8",
      env: { ...env, ...extra },
    });
  return { base, run };
}

test("the test-masking probe ignores an inherited GIT_DIR / GIT_INDEX_FILE (suite run from a git hook)", (t) => {
  // A decoy repository of its own, in a temp directory, built with a clean environment.
  const decoy = mkdtempSync(join(tmpdir(), "omni-queue-masking-decoy-"));
  t.after(() => rmSync(decoy, { recursive: true, force: true }));
  const inDecoy = (...args) => {
    const res = spawnSync("git", ["-C", decoy, ...args], {
      encoding: "utf8",
      env: PROBE_GIT_ENV(),
    });
    assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
    return res.stdout.trim();
  };
  inDecoy("init", "-q");
  writeFileSync(join(decoy, "d.txt"), "decoy\n");
  inDecoy("add", "d.txt");
  inDecoy("commit", "-q", "-m", "decoy");
  const head = inDecoy("rev-parse", "HEAD");
  const index = join(decoy, "inherited-index");

  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  t.after(restore);
  process.env.GIT_DIR = join(decoy, ".git");
  process.env.GIT_INDEX_FILE = index;
  try {
    const probe = maskingProbe(t);
    const withSha = probe.run({ GITHUB_BASE_SHA: probe.base });
    assert.equal(withSha.status, 1, withSha.stdout + withSha.stderr);
    assert.match(withSha.stderr, /a\.test\.ts: asserts 2 → 1/);
  } finally {
    restore();
  }
  assert.equal(inDecoy("rev-parse", "HEAD"), head, "no commit landed in the decoy");
  assert.equal(inDecoy("rev-list", "--count", "HEAD"), "1");
  assert.equal(inDecoy("status", "--porcelain"), "", "the decoy's index and tree are unchanged");
  assert.equal(existsSync(index), false, "the inherited index was never written");
});

test("T13-f: the test-masking probe ignores git configuration and templates passed down through the environment", (t) => {
  // What a caller (a git hook running the suite, a CI step) can pass down: `-c` pairs through
  // GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n and GIT_CONFIG_PARAMETERS, and a
  // template directory whose hooks `git init` copies. Each would make the probe's commits fail.
  const hostile = mkdtempSync(join(tmpdir(), "omni-queue-masking-hostile-"));
  t.after(() => rmSync(hostile, { recursive: true, force: true }));
  for (const dir of ["hooks", join("template", "hooks")]) {
    spawnSync("mkdir", ["-p", join(hostile, dir)]);
    writeFake(join(hostile, dir), "pre-commit", "echo 'hostile hook ran' >&2; exit 1");
  }
  const vars = {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: join(hostile, "hooks"),
    GIT_CONFIG_KEY_1: "commit.gpgsign",
    GIT_CONFIG_VALUE_1: "true",
    GIT_CONFIG_PARAMETERS: "'user.signingkey'='no-such-key'",
    GIT_TEMPLATE_DIR: join(hostile, "template"),
  };
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  t.after(restore);
  Object.assign(process.env, vars);
  try {
    for (const key of Object.keys(vars)) {
      assert.equal(PROBE_GIT_ENV()[key], undefined, `${key} is not passed to the fixture`);
    }
    const probe = maskingProbe(t);
    const result = probe.run({ GITHUB_BASE_SHA: probe.base });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /a\.test\.ts: asserts 2 → 1/);
    assert.doesNotMatch(result.stderr, /hostile hook ran/);
  } finally {
    restore();
  }
});
