import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// #5542 — Node on Windows needs shell execution for npm.cmd. Keep the
// platform-specific behavior covered for the standalone version checker.
const { buildNpmExecOptions, SERVICE_VERSION_PATTERN } =
  await import("../../src/lib/services/installers/utils.ts");

test("#5542 npm exec options enable the shell on win32 (resolves npm.cmd → no ENOENT)", () => {
  const win = buildNpmExecOptions("win32", { cwd: "/x", timeoutMs: 1000 });
  assert.equal(win.shell, true, "win32 must enable the shell so npm.cmd resolves");
  assert.equal(win.timeout, 1000);
  assert.equal(win.cwd, "/x");

  const linux = buildNpmExecOptions("linux", { cwd: "/x", timeoutMs: 1000 });
  assert.notEqual(linux.shell, true, "non-win32 must not enable the shell");
});

test("#5542 the update version spec is validated before it is shell-joined (Hard Rule #13)", () => {
  assert.ok(SERVICE_VERSION_PATTERN.test("3.8.43"));
  assert.ok(SERVICE_VERSION_PATTERN.test("3.8.43-beta.1"));
  assert.ok(!SERVICE_VERSION_PATTERN.test("1.0.0; rm -rf /"));
  assert.ok(!SERVICE_VERSION_PATTERN.test("$(whoami)"));
  assert.ok(!SERVICE_VERSION_PATTERN.test("1.0 && curl evil"));
});

test("#5542 the standalone npm version checker uses the platform-specific exec options", () => {
  const checkSrc = fs.readFileSync(
    new URL("../../src/lib/system/versionCheck.ts", import.meta.url),
    "utf8"
  );
  const npmCalls = checkSrc.match(/execFn\(\s*"npm",/g) || [];
  const npmViaHelper = checkSrc.match(/"npm",[\s\S]{0,120}?buildNpmExecOptions\(/g) || [];
  assert.ok(npmCalls.length > 0, "the standalone version checker includes npm execution");
  assert.equal(
    npmViaHelper.length,
    npmCalls.length,
    `all ${npmCalls.length} npm calls must route through buildNpmExecOptions`
  );
});
