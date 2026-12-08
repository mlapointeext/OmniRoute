import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const probe = new URL("../../../scripts/ci/check-docker-node-runtime.mjs", import.meta.url);

function runProbe(version, env = {}) {
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `Object.defineProperty(process.versions, "node", { value: ${JSON.stringify(version)} });
       await import(${JSON.stringify(probe.href)});`,
    ],
    { encoding: "utf8", env: { ...process.env, ...env } }
  );
}

for (const version of ["26.5.0", "26.12.0", "25.9.0", "27.0.0"]) {
  test(`image runtime probe rejects Node ${version}`, () => {
    const result = runProbe(version);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /requires Node 26\.12\.1 or newer in the 26\.x line/);
  });
}

for (const version of ["26.12.1", "26.12.2", "26.13.0"]) {
  test(`image runtime probe accepts patched Node ${version}`, () => {
    const result = runProbe(version);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`Node ${version.replaceAll(".", "\\.")}`));
  });
}

test("image runtime probe checks the running binary rather than NODE_VERSION metadata", () => {
  const result = runProbe("26.5.0", { NODE_VERSION: "26.12.1" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /26\.5\.0/);
});
