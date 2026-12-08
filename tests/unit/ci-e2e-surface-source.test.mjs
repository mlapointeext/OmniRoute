import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const MERGE_FILES = "scripts/quality/pr-merge-files.mjs";
const CLASSIFY = "scripts/quality/classify-pr-changes.mjs";

const UI_PAGE = "src/app/(dashboard)/dashboard/widgets/page.tsx";
const BACKEND = "src/lib/db/widgets.ts";

function sh(cwd, command, args, env = {}) {
  const { NODE_TEST_CONTEXT: _context, ...parent } = process.env;
  return spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...parent, GIT_CONFIG_NOSYSTEM: "1", ...env },
  });
}

// A toy origin: a pull request that changes backend code only, a base that moved afterwards
// and changed an interface file the pull request never touched, and GitHub's merge commit of
// the two (first parent the base tip, second the pull request head).
function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "e2e-surface-source-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const origin = join(root, "origin");
  mkdirSync(origin);
  const git = (cwd, ...args) => {
    const run = sh(cwd, "git", [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ]);
    assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  const put = (file, text) => {
    mkdirSync(dirname(join(origin, file)), { recursive: true });
    writeFileSync(join(origin, file), text);
  };
  for (const file of [MERGE_FILES, CLASSIFY]) {
    mkdirSync(dirname(join(origin, file)), { recursive: true });
    cpSync(join(REPO, file), join(origin, file));
  }
  put(UI_PAGE, "export const page = 1;\n".repeat(20));
  put(BACKEND, "export const widgets = 1;\n");
  git(origin, "init", "-q", "-b", "base");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "base");
  git(origin, "checkout", "-q", "-b", "pr");
  put(BACKEND, "export const widgets = 2;\n");
  git(origin, "add", "-A");
  git(origin, "commit", "-q", "-m", "pr");
  git(origin, "checkout", "-q", "base");
  put(UI_PAGE, "export const page = 2;\n".repeat(20));
  git(origin, "commit", "-q", "-am", "base moved: an interface file");
  const base = git(origin, "rev-parse", "HEAD");
  git(origin, "merge", "-q", "--no-ff", "-m", "Merge pr into base", "pr");
  const merge = git(origin, "rev-parse", "HEAD");
  git(origin, "reset", "-q", "--hard", base);

  // A workspace at the merge commit, with its full history or that commit alone.
  let count = 0;
  const workspace = ({ depth } = {}) => {
    const ws = join(root, `ws-${++count}`);
    mkdirSync(ws);
    git(ws, "init", "-q");
    git(ws, "remote", "add", "origin", `file://${origin}`);
    if (depth === 1) git(ws, "fetch", "-q", "--no-tags", "--depth=1", "origin", merge);
    else
      git(ws, "fetch", "-q", "--no-tags", "origin", "+refs/heads/*:refs/remotes/origin/*", merge);
    git(ws, "checkout", "-q", "--detach", merge);
    return ws;
  };
  return { root, base, workspace, git };
}

const read = (ws, file) =>
  existsSync(join(ws, file)) ? readFileSync(join(ws, file), "utf8") : null;
const outputs = (text) =>
  Object.fromEntries(
    String(text ?? "")
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
  );

test("on a shallow checkout the script fetches the first parent and lists the same files", (t) => {
  const box = sandbox(t);
  const ws = box.workspace({ depth: 1 });
  assert.notEqual(sh(ws, "git", ["cat-file", "-e", `${box.base}^{commit}`]).status, 0);
  const run = sh(ws, process.execPath, [MERGE_FILES, "merge-files.txt"]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(read(ws, "merge-files.txt"), `${BACKEND}\n`);
});

test("a first parent that cannot be fetched leaves no list, so e2eSurface is true", (t) => {
  const box = sandbox(t);
  const ws = box.workspace({ depth: 1 });
  box.git(ws, "remote", "set-url", "origin", `file://${join(box.root, "missing")}`);
  writeFileSync(join(ws, "merge-files.txt"), "README.md\n");
  const run = sh(ws, process.execPath, [MERGE_FILES, "merge-files.txt"]);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /first parent/);
  assert.equal(read(ws, "merge-files.txt"), null);
  writeFileSync(join(ws, "changed-files.txt"), `${BACKEND}\n`);
  const cli = sh(ws, process.execPath, [
    CLASSIFY,
    "changed-files.txt",
    "--e2e-surface-from",
    "merge-files.txt",
  ]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(outputs(cli.stdout).e2eSurface, "true");
});

test("the script refuses an output path outside the workspace", (t) => {
  const box = sandbox(t);
  const ws = box.workspace();
  const run = sh(ws, process.execPath, [MERGE_FILES, "../escaped.txt"]);
  assert.equal(run.status, 1);
  assert.equal(existsSync(join(box.root, "escaped.txt")), false);
});

// --e2e-surface-from changes the source of e2eSurface only: the five flags and the domains
// still read the main list.
test("classifier: --e2e-surface-from feeds e2eSurface alone and fails closed", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "e2e-surface-cli-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "changed-files.txt"), `${UI_PAGE}\n${BACKEND}\n`);
  writeFileSync(join(cwd, "merge-files.txt"), `${BACKEND}\n`);
  writeFileSync(join(cwd, "empty.txt"), "");
  const cli = (...args) => sh(cwd, process.execPath, [join(REPO, CLASSIFY), ...args]);
  const base = outputs(cli("changed-files.txt").stdout);
  assert.equal(base.e2eSurface, "true");
  const merged = cli("changed-files.txt", "--e2e-surface-from", "merge-files.txt");
  assert.equal(merged.status, 0, merged.stderr);
  assert.deepEqual(outputs(merged.stdout), { ...base, e2eSurface: "false" });
  // A merge that changes nothing on top of the base: an empty list, nothing on the surface.
  assert.equal(
    outputs(cli("changed-files.txt", "--e2e-surface-from", "empty.txt").stdout).e2eSurface,
    "false"
  );
  for (const args of [["--e2e-surface-from", "missing.txt"], ["--e2e-surface-from"]]) {
    const missing = cli("changed-files.txt", ...args);
    assert.equal(missing.status, 0, missing.stderr);
    assert.deepEqual(outputs(missing.stdout), { ...base, e2eSurface: "true" }, args.join(" "));
  }
  const escaped = cli("changed-files.txt", "--e2e-surface-from", "../merge-files.txt");
  assert.equal(escaped.status, 1);
  assert.match(escaped.stderr, /escapes the workspace/);
});
