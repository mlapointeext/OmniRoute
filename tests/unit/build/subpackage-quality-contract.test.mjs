import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const openCodePackages = ["opencode-plugin", "opencode-plugin-v2", "opencode-provider"];

test("OpenCode packages disable npm lifecycle scripts by default", () => {
  for (const name of openCodePackages) {
    assert.match(read(`@omniroute/${name}/.npmrc`), /^ignore-scripts=true$/m, name);
  }
});
