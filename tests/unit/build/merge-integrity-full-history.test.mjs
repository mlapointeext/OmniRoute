// Why Merge integrity keeps the full clone outside omni-queue candidates (independent review of
// C8, 2026-11-29), and why Package Artifact no longer needs history for its provenance ref (C8,
// 2026-12-02; the depth table of every job is tests/unit/build/ci-checkout-depth.test.mjs).
//
// check:agent-skills-sync finds its diff base through resolvePrDiffBase
// (scripts/check/lib/gateMode.mjs): `git merge-base HEAD <base>`. On a shallow checkout the base
// side and the merge are both shallow tips, so no merge base resolves, the generator prints
// "SKIP base-unresolved" and exits 0: a PR that edits a generated SKILL.md by hand would pass. The
// test below builds that history in a scratch repository and resolves the base both ways.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolvePrDiffBase } from "../../../scripts/check/lib/gateMode.mjs";

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
  }).trim();
}

function commit(cwd, file, text, message) {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

test("a shallow checkout resolves no diff base for the generated-skills gate", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "merge-integrity-shallow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, "src");
  execFileSync("git", ["init", "-q", "-b", "base", src]);
  commit(src, "a.txt", "0\n", "B0");
  git(src, "switch", "-q", "-c", "pr");
  commit(src, "skill.md", "hand edit\n", "P");
  git(src, "switch", "-q", "base");
  const moved = commit(src, "a.txt", "1\n", "B1");
  git(src, "merge", "-q", "--no-ff", "-m", "M", "pr");
  const env = { BASE_SHA: moved };

  // Full history: the merge base is the moved base.
  const full = join(dir, "full");
  git(dir, "clone", "-q", "--no-hardlinks", src, full);
  assert.equal(resolvePrDiffBase({ env, cwd: full })?.sha, moved);

  // Depth 1 plus the base commit fetched alone (what a shallow Merge integrity would hold).
  const shallow = join(dir, "shallow");
  git(dir, "clone", "-q", "--depth=1", `file://${src}`, shallow);
  git(shallow, "fetch", "-q", "--depth=1", "origin", moved);
  assert.ok(git(shallow, "cat-file", "-t", moved), "the base commit is present");
  assert.equal(resolvePrDiffBase({ env, cwd: shallow }), null, "no merge base: the gate skips");
});
