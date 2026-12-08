/** Release automation uses this metadata to publish installer assets for the fork. */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("electron-builder release metadata targets the fork's GitHub repository", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "electron/package.json"), "utf8"));
  assert.deepEqual(pkg.build.publish, {
    provider: "github",
    owner: "mlapointeext",
    repo: "OmniRoute",
  });
});
