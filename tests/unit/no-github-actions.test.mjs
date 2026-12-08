import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import test from "node:test";

const githubDir = new URL("../../.github/", import.meta.url);

function yamlFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && /\.ya?ml$/i.test(entry.name))
    .map((entry) => `${entry.parentPath}/${entry.name}`)
    .sort();
}

test("the repository provides no executable GitHub Actions definitions", () => {
  for (const location of ["workflows/", "actions/"]) {
    assert.deepEqual(
      yamlFiles(new URL(location, githubDir)),
      [],
      `unexpected YAML in .github/${location}`
    );
  }
});
