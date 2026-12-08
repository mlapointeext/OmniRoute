import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

// The webpack persistent filesystem cache adds about 2.5 GB of peak build memory
// at a 6144 MB heap cap, so production builds turn it off unless the operator
// opts in with OMNIROUTE_WEBPACK_BUILD_CACHE=1.
const repoRoot = process.cwd();
const nextConfigUrl = pathToFileURL(path.join(repoRoot, "next.config.mjs")).href;
const { default: nextConfig } = await import(`${nextConfigUrl}?case=webpack-build-cache`);

const FILESYSTEM_CACHE = { type: "filesystem" };

function runWebpackHook(dev: boolean, optIn: string | undefined) {
  const previous = process.env.OMNIROUTE_WEBPACK_BUILD_CACHE;
  if (optIn === undefined) delete process.env.OMNIROUTE_WEBPACK_BUILD_CACHE;
  else process.env.OMNIROUTE_WEBPACK_BUILD_CACHE = optIn;
  try {
    const config: Record<string, unknown> = {
      cache: FILESYSTEM_CACHE,
      context: repoRoot,
      ignoreWarnings: [],
      optimization: { splitChunks: { cacheGroups: {} } },
      plugins: [],
    };
    nextConfig.webpack(config, { dev, isServer: true, defaultLoaders: { babel: {} }, webpack: {} });
    return config.cache;
  } finally {
    if (previous === undefined) delete process.env.OMNIROUTE_WEBPACK_BUILD_CACHE;
    else process.env.OMNIROUTE_WEBPACK_BUILD_CACHE = previous;
  }
}

test("production webpack builds disable the persistent cache by default", () => {
  assert.equal(runWebpackHook(false, undefined), false);
});

test("only OMNIROUTE_WEBPACK_BUILD_CACHE=1 keeps the production cache", () => {
  assert.equal(runWebpackHook(false, "1"), FILESYSTEM_CACHE);
  assert.equal(runWebpackHook(false, "true"), false);
  assert.equal(runWebpackHook(false, "0"), false);
});

test("dev builds keep the cache Next configured", () => {
  assert.equal(runWebpackHook(true, undefined), FILESYSTEM_CACHE);
});

// Docker inherits ARG and ENV from the named parent stage. Both node build
// entry points must receive the opt-in before their separate build steps.
for (const { dockerfile, stageName, parent } of [
  { dockerfile: "Dockerfile", stageName: "builder", parent: "build-deps" },
  { dockerfile: "Dockerfile", stageName: "desktop-builder", parent: "build-deps" },
  { dockerfile: "Dockerfile.bun", stageName: "builder", parent: null },
]) {
  test(`${dockerfile} ${stageName} passes OMNIROUTE_WEBPACK_BUILD_CACHE to the build`, () => {
    const lines = fs.readFileSync(path.join(repoRoot, dockerfile), "utf-8").split("\n");
    function findStage(name: string) {
      const start = lines.findIndex(
        (line) => line.trim().match(/^FROM\s+\S+\s+AS\s+(\S+)/i)?.[1] === name
      );
      assert.ok(start >= 0, `${dockerfile} must have a ${name} stage`);
      const next = lines.findIndex((line, index) => index > start && /^FROM\s+/i.test(line.trim()));
      return lines.slice(start, next === -1 ? undefined : next);
    }

    const stage = findStage(stageName);
    if (parent) assert.match(stage[0], new RegExp(`^FROM ${parent} AS ${stageName}$`));
    const inherited = parent ? findStage(parent) : [];
    const scope = [...inherited, ...stage];
    const argIdx = scope.findIndex((line) =>
      /^ARG\s+OMNIROUTE_WEBPACK_BUILD_CACHE\b/.test(line.trim())
    );
    const envIdx = scope.findIndex((line) =>
      /^ENV\s+OMNIROUTE_WEBPACK_BUILD_CACHE=\$\{?OMNIROUTE_WEBPACK_BUILD_CACHE\}?$/.test(
        line.trim()
      )
    );
    const buildIdx = stage.findIndex(
      (line) => !line.trim().startsWith("#") && /\b(npm|bun) run (--quiet )?build\b/.test(line)
    );
    assert.ok(argIdx >= 0, `${dockerfile} ${stageName} must have the ARG in scope`);
    assert.ok(envIdx > argIdx, `${dockerfile} must promote the ARG to ENV`);
    assert.ok(buildIdx >= 0, `${dockerfile} ${stageName} must run the build`);
    assert.ok(
      inherited.length + buildIdx > envIdx,
      `${dockerfile} must set the ENV before the build step`
    );
  });
}
