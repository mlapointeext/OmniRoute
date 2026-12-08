import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const npm = JSON.parse(read("config/ci/toolchain.json")).npm;
const instructions = (file) =>
  read(file)
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n")
    .replace(/[ \t]*\\\r?\n[ \t]*/g, " ");

for (const file of ["Dockerfile", "Dockerfile.bun", "docker/devin-bridge/Dockerfile"]) {
  test(`${file} pins npm and proves the lockfile install with workspace optionals`, () => {
    const source = instructions(file);
    assert.ok(source.includes(`npm@${npm}`), "bootstrap must match config/ci/toolchain.json");
    assert.doesNotMatch(source, /npm@latest/);
    assert.match(source, /\bnpm --version\b/);
    const install = source.search(/\bnpm ci --include=optional\b.*--ignore-scripts/);
    const verify = source.indexOf("node scripts/ci/verify-ci-install.mjs");
    assert.ok(install >= 0 && verify > install, "verify the npm tree after a script-free install");
    const beforeInstall = source.slice(0, install).replace(/^COPY --chown=\S+ /gm, "COPY ");
    assert.match(beforeInstall, /COPY .*\.npmrc/);
    for (const workspace of JSON.parse(read("package.json")).workspaces) {
      assert.ok(
        beforeInstall.includes(`COPY ${workspace}/package.json ./${workspace}/package.json`) ||
          beforeInstall.includes(`COPY ${workspace}/ ./${workspace}/`),
        `copy ${workspace} before the locked install`
      );
    }
  });
}

test("the builder pins npm, and the Wolfi runner keeps its apk npm-12", () => {
  const source = instructions("Dockerfile");
  const bootstrap = source.split("\n").find((line) => line.includes(`npm@${npm}`));
  assert.match(bootstrap, /--ignore-scripts/);
  assert.doesNotMatch(bootstrap, /npm-cve-patch/);
  // npm 11's bundled minimatch and glob carry CVEs that Wolfi's npm-12 package has
  // fixed (#21293), and npm 12 runs only allow-listed lifecycle scripts for the app's
  // runtime installers. The runner must not take npm from the builder stage.
  const runtime = source.split(/^FROM [^\n]+ AS runtime-os$/m)[1].split(/^FROM\s/m)[0];
  assert.match(runtime, /\bapk add --no-cache nodejs-26 npm-12\b/);
  assert.doesNotMatch(source, /^COPY --from=base \/usr\/local\/lib\/node_modules\/npm\b/m);
});

test("the bridge checks the SQLite prebuild without a package rebuild or compiler", () => {
  const source = instructions("docker/devin-bridge/Dockerfile");
  assert.doesNotMatch(source, /\bnpm rebuild\b|\bnode-gyp\b|(?:^|\s)g\+\+(?=\s|$)/);
  assert.match(source, /^RUN --network=none claude --version && devin --version$/m);
});

const claudeFinalizer =
  'RUN --network=none node "$(npm root --global)/@anthropic-ai/claude-code/install.cjs"';

test("the bridge materializes the pinned Claude binary offline before the CLI smoke", () => {
  const source = instructions("docker/devin-bridge/Dockerfile");
  const install = source.indexOf('"@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"');
  const prepare = source.indexOf(claudeFinalizer);
  const smoke = source.indexOf("RUN --network=none claude --version");
  assert.ok(install >= 0 && prepare > install && prepare < smoke);
});

test("each CLI gets a separate script-free npm transaction with explicit offline finalizers", () => {
  const core = instructions("Dockerfile").split("FROM runner-base AS runner-cli-core\n")[1];
  const installs = core.match(/npm install -g [^&\n]+/g);
  assert.equal(installs?.length, 5);
  for (const install of installs) {
    assert.match(install, /--ignore-scripts\b.*--include=optional\b.*\S+@\d+\.\d+\.\d+\s*$/);
  }
  assert.doesNotMatch(core, /--allow-scripts|\bnpm rebuild\b/);
  assert.ok(core.includes(claudeFinalizer));
  assert.match(
    core,
    /^RUN --network=none node "\$\(npm root --global\)\/openclaw\/scripts\/postinstall-bundled-plugins\.mjs"$/m
  );
  assert.match(
    core,
    /^RUN --network=none codex --version && claude --version && droid --version && openclaw --version && qodercli --version$/m
  );
});

test("Dockerfile.bun node-deps copies every script its install checks import", () => {
  const source = read("Dockerfile.bun");
  const stage = source.split(/^FROM [^\n]+ AS node-deps$/m)[1].split(/^FROM\s/m)[0];
  const copied = new Set();
  for (const [, args] of stage.matchAll(/^COPY ((?:scripts|config)\/[^\n]+)$/gm)) {
    const parts = args.trim().split(/\s+/);
    const destination = parts.pop();
    for (const file of parts) {
      copied.add(
        destination.endsWith("/")
          ? `${destination.replace(/^\.\//, "")}${file.split("/").pop()}`
          : destination.replace(/^\.\//, "")
      );
    }
  }
  for (const file of copied) {
    if (!file.endsWith(".mjs")) continue;
    const dir = file.split("/").slice(0, -1);
    for (const [, specifier] of read(file).matchAll(/^import [^\n]* from "(\.{1,2}\/[^"]+)";$/gm)) {
      const target = [...dir];
      for (const part of specifier.split("/")) {
        if (part === "..") target.pop();
        else if (part !== ".") target.push(part);
      }
      assert.ok(
        copied.has(target.join("/")),
        `${file} imports ${target.join("/")}, which node-deps does not copy`
      );
    }
  }
});
