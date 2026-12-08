import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
const SELECTOR = new URL("../../scripts/release/radar-export-target.mjs", import.meta.url);
const REMOTE_HEADS = [
  `${"a".repeat(40)}\trefs/heads/release/v3.8.55`,
  `${"b".repeat(40)}\trefs/heads/release/v3.9.0-rc`,
  `${"c".repeat(40)}\trefs/heads/release/v3.8.9`,
];

test("radar export chooses the highest stable release numerically", async () => {
  const { pickHighestReleaseBranch } = await import(SELECTOR.href);
  assert.equal(
    pickHighestReleaseBranch([
      "release/v3.8.9",
      "release/v3.8.55",
      "release/v3.8.54",
      "release/v3.9.0-rc",
      "main",
    ]),
    "release/v3.8.55"
  );
  assert.equal(pickHighestReleaseBranch(["release/v3.9.0", "release/v3.10.0"]), "release/v3.10.0");
  assert.equal(pickHighestReleaseBranch(REMOTE_HEADS), "release/v3.8.55");
  assert.equal(pickHighestReleaseBranch([]), null);
});

test("radar export target CLI reads remote heads from stdin and fails without a stable release", () => {
  const run = (refs) =>
    spawnSync(process.execPath, [fileURLToPath(SELECTOR)], {
      input: `${refs.join("\n")}\n`,
      encoding: "utf8",
    });

  const selected = run(REMOTE_HEADS);
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(selected.stdout.trim(), "release/v3.8.55");

  const noStable = run([REMOTE_HEADS[1]]);
  assert.equal(typeof noStable.status, "number");
  assert.notEqual(noStable.status, 0);
  assert.equal(noStable.stdout, "");
});
