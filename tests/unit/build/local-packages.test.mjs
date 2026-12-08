import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const host = execFileSync("uname", ["-s"], { encoding: "utf8" }).trim();
const make = execFileSync("which", ["make"], { encoding: "utf8" }).trim();
const run = promisify(execFile);
const version = JSON.parse(readFileSync(join(repo, "electron/package.json"), "utf8")).version;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "omniroute package test "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of [
    "Makefile",
    "package.json",
    "electron/package.json",
    "scripts/build/local-packages.mjs",
  ]) {
    const source = join(repo, path);
    if (!existsSync(source)) continue;
    mkdirSync(join(root, path, ".."), { recursive: true });
    cpSync(source, join(root, path));
  }
  mkdirSync(join(root, "node_modules"));
  const bin = join(root, "tools");
  mkdirSync(bin);
  writeFileSync(join(bin, "package.json"), '{"type":"commonjs"}');
  const log = join(root, "docker.log");
  const fake = `#!${process.execPath}
const { appendFileSync, mkdirSync, readdirSync, writeFileSync } = require("node:fs");
const { basename, join } = require("node:path");
const mode = basename(process.argv[1]);
if (mode === "node" && process.argv[2].endsWith("local-packages.mjs")) {
  const child = require("node:child_process").spawnSync(process.execPath, process.argv.slice(2), { stdio: "inherit" });
  process.exit(child.status ?? 1);
}
const args = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1];
appendFileSync(process.env.TEST_LOG, JSON.stringify([mode, ...args]) + "\\n");
if (mode === "docker" && process.env.TEST_DOCKER_HOST && process.env.DOCKER_HOST !== process.env.TEST_DOCKER_HOST)
  process.exit(55);
const missing = process.env.TEST_MISSING;
const files = {
  dmg: Buffer.concat([Buffer.from("fixture"), Buffer.from("koly"), Buffer.alloc(508)]),
  deb: Buffer.from("!<arch>\\ndebian-binary fixture"),
  rpm: Buffer.from("edabeedb010203040506", "hex"),
  flatpak: Buffer.from("666c617470616b00010089e5", "hex"),
  AppImage: Buffer.from("7f454c460000000041490201", "hex")
};
function artifact(ext, dir, arch) {
  if (ext === missing) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "OmniRoute-${version}-" + arch + "." + ext),
    ext === process.env.TEST_CORRUPT ? "corrupted" : files[ext]);
}
if (mode === "docker" && args[1] === "build") {
  if (process.env.TEST_FAIL === "docker") process.exit(48);
  const output = value("--output");
  if (output?.startsWith("type=local,dest=")) {
    const dest = output.slice("type=local,dest=".length);
    if (process.env.TEST_EMPTY_OUTPUT && readdirSync(dest).length !== 0) process.exit(56);
    const arch = value("--platform") === "linux/arm64" ? "arm64" : "x64";
    for (const ext of args.find((a) => a.startsWith("PACKAGE_FORMATS=")).split("=")[1].split(",")) {
      artifact(ext, dest, arch);
    }
  } else if (args.includes("--iidfile")) {
    writeFileSync(value("--iidfile"), "sha256:" + "1".repeat(64));
    writeFileSync(join(process.cwd(), value("--tag").replace(":", "_")), value("--platform"));
  }
}
if (mode === "docker" && args[0] === "image") {
  const { readFileSync } = require("node:fs");
  process.stdout.write(readFileSync(join(process.cwd(), args.at(-1).replace(":", "_")), "utf8"));
}
if (mode === "npm" && args.includes("build:local")) {
  if (process.env.TEST_FAIL === "mac") process.exit(49);
  const output = args.find((a) => a.startsWith("--config.directories.output=")).split("=")[1];
  artifact("dmg", output, process.env.ELECTRON_TARGET_ARCHS);
}
`;
  for (const command of ["docker", "npm", "node"])
    writeFileSync(join(bin, command), fake, { mode: 0o755 });
  const build = (target, environment = {}, options = []) =>
    run(make, [...options, target], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TEST_LOG: log,
        PACKAGE_ARCH: process.arch,
        RELEASE_ASSET_BASE_URL: `https://example.invalid/releases/v${version}`,
        ...environment,
      },
    });
  return { build, root, log };
}

const packageName = (ext, arch = process.arch) => `OmniRoute-${version}-${arch}.${ext}`;

function expectReleaseManifest(release, filenames) {
  const sorted = [...filenames].sort();
  assert.deepEqual(readdirSync(release).sort(), [...sorted, "SHA256SUMS"].sort());
  const expected = sorted
    .map((file) => {
      const digest = createHash("sha256")
        .update(readFileSync(join(release, file)))
        .digest("hex");
      return `${digest}  ${file}\n`;
    })
    .join("");
  assert.equal(readFileSync(join(release, "SHA256SUMS"), "utf8"), expected);
  const cask = readFileSync(join(release, "omniroute-fork.rb"), "utf8");
  const dmgDigest = createHash("sha256").update(readFileSync(join(release, packageName("dmg"))));
  assert(cask.includes(`sha256 "${dmgDigest.digest("hex")}"`));
  return cask;
}

test("build-linux selects the Docker server stage and a distinct tag for each requested architecture", async (t) => {
  const { build, log } = fixture(t);
  await Promise.all([
    build("build-linux", { LINUX_PLATFORM: "linux/arm64" }),
    build("build-linux", { LINUX_PLATFORM: "linux/amd64" }),
  ]);
  const commands = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
  for (const [platform, arch] of [
    ["linux/arm64", "arm64"],
    ["linux/amd64", "x64"],
  ]) {
    const args = commands.find(
      ([tool, command, action, ...args]) =>
        tool === "docker" && command === "buildx" && action === "build" && args.includes(platform)
    );
    assert(args?.includes("runner-base"), `expected ${platform} server build`);
    assert(args.includes(`omniroute-local:${version}-${arch}`));
  }
});

test("invalid Linux platforms fail before invoking Docker", async (t) => {
  const { build, log } = fixture(t);
  await assert.rejects(
    build("build-linux", { LINUX_PLATFORM: "linux/386" }),
    /linux\/arm64.*linux\/amd64/
  );
  assert(!existsSync(log));
});

test("missing Docker produces a prerequisite error", async (t) => {
  const { build, root } = fixture(t);
  const nodeOnly = join(root, "node only");
  mkdirSync(nodeOnly);
  writeFileSync(join(nodeOnly, "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, {
    mode: 0o755,
  });
  await assert.rejects(build("package-deb", { PATH: nodeOnly }), /Docker with Buildx is required/);
});

test("a stale package cannot satisfy a successful Docker command that exports nothing", async (t) => {
  const { build, root } = fixture(t);
  await build("package-deb");
  const prior = readFileSync(join(root, "dist/local", version, process.arch, packageName("deb")));
  await assert.rejects(build("package-deb", { TEST_MISSING: "deb" }), /did not produce.*\.deb/);
  assert.deepEqual(
    readFileSync(join(root, "dist/local", version, process.arch, packageName("deb"))),
    prior
  );
});

test("parallel Linux desktop builds export separate arm64 and x64 packages", async (t) => {
  const { build, root } = fixture(t);
  await Promise.all([
    build("build-linux-desktop", { LINUX_PLATFORM: "linux/arm64" }),
    build("build-linux-desktop", { LINUX_PLATFORM: "linux/amd64" }),
  ]);
  for (const arch of ["arm64", "x64"]) {
    for (const ext of ["AppImage", "deb"]) {
      assert(existsSync(join(root, "dist/local", version, arch, packageName(ext, arch))));
    }
  }
});

test(
  "parallel Make stages a complete local release with independently correct checksums",
  { skip: host !== "Darwin" },
  async (t) => {
    const { build, root } = fixture(t);
    const { stdout } = await build("packages", { TEST_EMPTY_OUTPUT: "1" }, ["-j4"]);
    const release = join(root, "dist/packages", version, process.arch);
    assert.match(stdout, /Staged/);
    const filenames = ["dmg", "deb", "rpm", "flatpak"]
      .map((ext) => packageName(ext))
      .concat("omniroute-fork.rb");
    const cask = expectReleaseManifest(release, filenames);
    assert(cask.includes("/v#{version}/"), "the release URL must interpolate the cask version");
    assert(cask.replaceAll("#{version}", version).includes(packageName("dmg")));
  }
);

test(
  "aggregate builds pair the native Mac with an explicit foreign Linux platform over Docker",
  { skip: host !== "Darwin" },
  async (t) => {
    const { build, root } = fixture(t);
    const linux = process.arch === "arm64" ? "x64" : "arm64";
    const endpoint = "unix:///private/tmp/isolated docker.sock";
    await build("packages");
    const same = join(root, "dist/packages", version, process.arch);
    const originalManifest = readFileSync(join(same, "SHA256SUMS"), "utf8");

    await build("packages", {
      DOCKER_HOST: endpoint,
      TEST_DOCKER_HOST: endpoint,
      LINUX_PLATFORM: linux === "x64" ? "linux/amd64" : "linux/arm64",
    });
    const mixed = join(root, "dist/packages", version, `${process.arch}-linux-${linux}`);
    const filenames = [
      packageName("dmg"),
      ...["deb", "rpm", "flatpak"].map((ext) => packageName(ext, linux)),
      "omniroute-fork.rb",
    ];
    const cask = expectReleaseManifest(mixed, filenames);
    assert(cask.replaceAll("#{version}", version).includes(packageName("dmg")));
    assert(cask.includes(process.arch === "arm64" ? "arch: :arm64" : "arch: :intel"));
    assert.equal(readFileSync(join(same, "SHA256SUMS"), "utf8"), originalManifest);
  }
);

test(
  "a failed or corrupt rebuild leaves the previously staged release intact",
  { skip: host !== "Darwin" },
  async (t) => {
    const { build, root } = fixture(t);
    await build("packages");
    const release = join(root, "dist/packages", version, process.arch);
    const completed = readFileSync(join(release, "SHA256SUMS"), "utf8");
    await assert.rejects(build("packages", { TEST_FAIL: "docker" }), /exited with status 48/);
    await assert.rejects(build("packages", { TEST_CORRUPT: "rpm" }), /invalid.*\.rpm/i);
    await assert.rejects(build("packages", { TEST_FAIL: "mac" }), /exited with status 49/);
    assert.equal(readFileSync(join(release, "SHA256SUMS"), "utf8"), completed);
  }
);
