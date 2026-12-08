// Exact CLI/lockfile contract for the injection-guard nightly. Runtime compatibility
// with structured HTTP errors is exercised by promptfoo-guard-json-error.test.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import * as yaml from "js-yaml";

const root = new URL("../../../", import.meta.url);
const read = (rel: string) => fs.readFileSync(new URL(rel, root), "utf8");
const pkg = JSON.parse(read("package.json")) as { devDependencies: Record<string, string> };
const lock = JSON.parse(read("package-lock.json")) as {
  packages: Record<string, { version?: string }>;
};

const EXACT_SEMVER = /^\d+\.\d+\.\d+$/;

test("promptfoo devDependency is pinned exactly and the lockfile agrees", () => {
  const declared = pkg.devDependencies.promptfoo;
  assert.ok(declared, "promptfoo must stay a devDependency (that is what `npm ci` installs)");
  assert.match(declared, EXACT_SEMVER, `exact pin expected, got range ${declared}`);
  const locked = lock.packages["node_modules/promptfoo"]?.version;
  assert.equal(locked, declared, "package-lock.json must resolve promptfoo to the pinned version");
});

test("guard config preserves error JSON as output and requires the expected HTTP status", () => {
  const config = yaml.load(read("promptfooconfig.yaml")) as {
    providers: { config: { transformResponse: string; validateStatus: string } }[];
  };
  assert.equal(config.providers[0].config.transformResponse, "JSON.stringify(json)");
  assert.equal(config.providers[0].config.validateStatus, "status === 400");
});
