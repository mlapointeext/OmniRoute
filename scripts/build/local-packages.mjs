import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const desktop = JSON.parse(readFileSync(join(root, "electron/package.json"), "utf8"));
const { version, build } = desktop;
const { productName, appId } = build;
const outputRoot = join(root, "dist");
const hostArch = process.arch;
const archs = { arm64: "linux/arm64", x64: "linux/amd64" };
const caskName = "omniroute-fork";
const linuxFormats = ["AppImage", "deb", "rpm", "flatpak"];

// The Make path accepts Electron's two supported desktop architectures and their
// Docker equivalents. Cross-building macOS would omit host-specific native deps.
function selectedArch() {
  const arch = process.env.PACKAGE_ARCH || hostArch;
  if (!Object.hasOwn(archs, arch)) fail("PACKAGE_ARCH must be arm64 or x64.");
  return arch;
}

function linuxArch(defaultArch) {
  const platform = process.env.LINUX_PLATFORM || archs[defaultArch];
  const arch = Object.keys(archs).find((key) => archs[key] === platform);
  if (!arch) fail("LINUX_PLATFORM must be linux/arm64 or linux/amd64.");
  return arch;
}

function fail(message) {
  throw new Error(message);
}

function execute(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    ...options,
  });
  if (result.error) fail(`${command}: ${result.error.message}`);
  if (result.status !== 0) {
    fail(
      `${command} exited with ${result.signal ? `signal ${result.signal}` : `status ${result.status}`}`
    );
  }
}

function checkDocker() {
  const options = { stdio: "ignore", timeout: 15_000 };
  const result = spawnSync("docker", ["buildx", "version"], options);
  if (result.error?.code === "ETIMEDOUT") fail("Docker Buildx did not respond within 15 seconds.");
  if (result.error || result.status !== 0) fail("Docker with Buildx is required.");
  const daemon = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], options);
  if (daemon.error || daemon.status !== 0)
    fail("Docker is installed, but its engine is unavailable or unresponsive.");
}

function checkMac(arch) {
  if (process.platform !== "darwin" || arch !== hostArch) {
    fail(`Native macOS packaging for ${arch} requires a macOS host running ${arch} Node.js.`);
  }
  if (spawnSync("xcode-select", ["-p"], { stdio: "ignore" }).status !== 0) {
    fail("Install the Xcode Command Line Tools before building the macOS app.");
  }
  if (!existsSync(join(root, "node_modules")))
    fail("Run npm ci --ignore-scripts at the repository root.");
}

function nameOf(ext, arch) {
  return `${productName}-${version}-${arch}.${ext}`;
}

function workDir(parent, prefix, callback) {
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, prefix));
  try {
    return callback(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function localDirectory(arch) {
  return join(outputRoot, "local", version, arch);
}

// These are early container-format checks. The manifest checks the exact output
// bytes. Installation and launch checks are separate from artifact assembly.
function checkArtifact(file, ext) {
  if (!existsSync(file) || !lstatSync(file).isFile())
    fail(`Build did not produce ${basename(file)}.`);
  const signatures = {
    dmg: ["6b6f6c79", lstatSync(file).size - 512],
    deb: ["213c617263683e0a", 0],
    rpm: ["edabeedb", 0],
    flatpak: ["666c617470616b00010089e5", 0],
    AppImage: ["414902", 8],
  };
  const [signature, offset] = signatures[ext];
  if (offset < 0) fail(`Invalid package container: ${basename(file)}.`);
  const expected = Buffer.from(signature, "hex");
  const actual = Buffer.alloc(expected.length);
  const fd = openSync(file, "r");
  try {
    if (
      readSync(fd, actual, 0, actual.length, offset) !== actual.length ||
      !actual.equals(expected)
    ) {
      fail(`Invalid package container: ${basename(file)}.`);
    }
  } finally {
    closeSync(fd);
  }
}

function placeFile(source, destination) {
  const directory = dirname(destination);
  workDir(directory, ".incoming-", (temporary) => {
    const file = join(temporary, basename(destination));
    copyFileSync(source, file);
    renameSync(file, destination);
  });
}

function localMac(arch, output) {
  const lock = join(root, ".build", "local-mac-package.lock");
  mkdirSync(dirname(lock), { recursive: true });
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error.code === "EEXIST")
      fail("A native macOS package build is already using this checkout.");
    throw error;
  }
  try {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(?:CSC_|APPLE_|GH_TOKEN$|GITHUB_TOKEN$)/.test(key)
      )
    );
    Object.assign(env, {
      NEXT_TELEMETRY_DISABLED: "1",
      ELECTRON_TARGET_PLATFORM: "darwin",
      ELECTRON_TARGET_ARCHS: arch,
      CSC_IDENTITY_AUTO_DISCOVERY: "false",
    });
    const options = { env };
    execute("node", ["scripts/ci/verify-ci-install.mjs"], options);
    execute("npm", ["run", "build"], options);
    execute(
      "node",
      ["scripts/build/standaloneBundle.mjs", "hydrate", "--platform", "darwin", "--arch", arch],
      options
    );
    execute(
      "npm",
      ["--prefix", "electron", "ci", "--ignore-scripts", "--no-audit", "--no-fund"],
      options
    );
    execute(
      "node",
      ["scripts/check/check-install-scripts.mjs", "--installed", "electron/package-lock.json"],
      options
    );
    execute(
      "npm",
      [
        "--prefix",
        "electron",
        "run",
        "build:local",
        "--",
        "--mac",
        "dmg",
        `--${arch}`,
        `--config.directories.output=${output}`,
        "--config.mac.identity=-",
        "--config.mac.notarize=false",
        `--config.mac.artifactName=${nameOf("${ext}", arch)}`,
      ],
      options
    );
  } finally {
    rmSync(lock, { recursive: true });
  }
}

function dockerArgs(arch, target) {
  return ["buildx", "build", "--platform", archs[arch], "--target", target];
}

function dockerServer(arch) {
  const tag = `omniroute-local:${version}-${arch}`;
  workDir(join(outputRoot, ".work"), "image-", (temporary) => {
    const iid = join(temporary, "image-id");
    execute("docker", [
      ...dockerArgs(arch, "runner-base"),
      "--load",
      "--iidfile",
      iid,
      "--tag",
      tag,
      ".",
    ]);
    if (!existsSync(iid) || !/^sha256:[a-f0-9]{64}\s*$/.test(readFileSync(iid, "utf8"))) {
      fail("Docker did not report the ID of a freshly built server image.");
    }
    const inspect = spawnSync(
      "docker",
      ["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", tag],
      {
        cwd: root,
        encoding: "utf8",
      }
    );
    if (inspect.status !== 0 || inspect.stdout.trim() !== archs[arch]) {
      fail(`Docker did not load ${tag} for ${archs[arch]}.`);
    }
  });
  console.log(`Built ${tag} (${archs[arch]})`);
}

function dockerPackages(arch, formats, output) {
  // --output is a Buildx CSV argument. Quote the field for paths containing commas.
  const dest = `dest=${output}`;
  const csvDest =
    dest.includes(",") || dest.includes('"') ? `"${dest.replaceAll('"', '""')}"` : dest;
  execute("docker", [
    ...dockerArgs(arch, "desktop-packages"),
    "--build-arg",
    `PACKAGE_FORMATS=${formats.join(",")}`,
    "--output",
    `type=local,${csvDest}`,
    ".",
  ]);
}

function checkFiles(output, arch, formats) {
  for (const ext of formats) checkArtifact(join(output, nameOf(ext, arch)), ext);
}

function focus(arch, formats, buildPackages) {
  workDir(join(outputRoot, ".work"), "packages-", (temporary) => {
    buildPackages(temporary);
    checkFiles(temporary, arch, formats);
    for (const ext of formats) {
      const name = nameOf(ext, arch);
      placeFile(join(temporary, name), join(localDirectory(arch), name));
      console.log(join(localDirectory(arch), name));
    }
  });
}

function releaseBase() {
  let url;
  try {
    url = new URL(process.env.RELEASE_ASSET_BASE_URL);
  } catch {
    fail(
      "Set RELEASE_ASSET_BASE_URL to an HTTPS release asset directory containing the package version."
    );
  }
  const path = url.pathname.replace(/\/+$/, "");
  // The directory must identify this release. Query strings, embedded credentials,
  // and fragments cannot serve as a shared base for multiple downloadable assets.
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !path.split("/").some((segment) => [version, `v${version}`].includes(segment))
  ) {
    fail(
      "RELEASE_ASSET_BASE_URL must be an HTTPS release asset directory containing the package version."
    );
  }
  url.pathname = path;
  return url;
}

function digest(file) {
  const fd = openSync(file, "r");
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytes = readSync(fd, buffer);
    while (bytes > 0) {
      hash.update(buffer.subarray(0, bytes));
      bytes = readSync(fd, buffer);
    }
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

function cask(directory, arch, base) {
  const dmg = nameOf("dmg", arch);
  const file = join(directory, dmg);
  checkArtifact(file, "dmg");
  const osArch = arch === "arm64" ? "arm64" : "intel";
  // The validated URL has no fragment, and URL.pathname percent-encodes literal
  // hash characters. Only the version segments below become Ruby expressions.
  const releasePath = base.pathname
    .split("/")
    .map((segment) => {
      if (segment === version) return "#{version}";
      if (segment === `v${version}`) return "v#{version}";
      return segment;
    })
    .join("/");
  const url = JSON.stringify(`${base.origin}${releasePath}/${productName}-#{version}-${arch}.dmg`);
  return `cask "${caskName}" do
  version "${version}"
  sha256 "${digest(file)}"

  url ${url}
  name "${productName}"
  desc "Desktop AI model router"
  homepage "${desktop.homepage}"

  depends_on arch: :${osArch}

  app "${productName}.app"
end
`;
}

function stageRelease(macArch, linuxArch, base) {
  const releaseParent = join(outputRoot, "packages", version);
  const releaseName = macArch === linuxArch ? macArch : `${macArch}-linux-${linuxArch}`;
  const runs = join(releaseParent, ".runs");
  mkdirSync(runs, { recursive: true });
  const staging = mkdtempSync(join(runs, `${releaseName}-`));
  let staged = false;
  try {
    // Let the Docker exporter populate an empty staging directory before
    // adding native artifacts. These expensive builds run sequentially.
    const formats = ["deb", "rpm", "flatpak"];
    dockerPackages(linuxArch, formats, staging);
    checkFiles(staging, linuxArch, formats);
    const dmg = nameOf("dmg", macArch);
    workDir(join(outputRoot, ".work"), "mac-", (macOutput) => {
      localMac(macArch, macOutput);
      checkFiles(macOutput, macArch, ["dmg"]);
      copyFileSync(join(macOutput, dmg), join(staging, dmg));
    });
    const caskFile = `${caskName}.rb`;
    writeFileSync(join(staging, caskFile), cask(staging, macArch, base));
    const files = [dmg, ...formats.map((ext) => nameOf(ext, linuxArch)), caskFile].sort();
    const manifest = files.map((file) => `${digest(join(staging, file))}  ${file}\n`).join("");
    writeFileSync(join(staging, "SHA256SUMS"), manifest);
    // Publish the complete directory in one rename and keep older snapshots
    // readable for consumers that resolved the previous link before the switch.
    workDir(releaseParent, ".link-", (temporary) => {
      const link = join(temporary, releaseName);
      symlinkSync(relative(releaseParent, staging), link);
      renameSync(link, join(releaseParent, releaseName));
    });
    staged = true;
    console.log(`Staged ${join(releaseParent, releaseName)}`);
  } finally {
    if (!staged) rmSync(staging, { recursive: true, force: true });
  }
}

const flathub = "https://dl.flathub.org/repo/flathub.flatpakrepo";
const flatpakBranch = "25.08";
const flatpakRuntime = "org.freedesktop.Platform";
const flatpakSdk = "org.freedesktop.Sdk";
const flatpakBase = "org.electronjs.Electron2.BaseApp";

function flatpakPackage(unpacked, artifact, arch) {
  const flatpakArch = arch === "arm64" ? "aarch64" : "x86_64";
  execute("flatpak", ["remote-add", "--user", "--if-not-exists", "flathub", flathub]);
  execute("flatpak", [
    "install",
    "--user",
    "--noninteractive",
    "--no-related",
    "--no-deps",
    "flathub",
    ...[flatpakRuntime, flatpakSdk, flatpakBase].map(
      (name) => `${name}/${flatpakArch}/${flatpakBranch}`
    ),
  ]);

  workDir(dirname(unpacked), "flatpak-", (temporary) => {
    const app = join(temporary, "app");
    const repo = join(temporary, "repo");
    execute("flatpak", [
      "build-init",
      `--arch=${flatpakArch}`,
      `--base=${flatpakBase}`,
      `--base-version=${flatpakBranch}`,
      app,
      appId,
      flatpakSdk,
      flatpakRuntime,
      flatpakBranch,
    ]);

    const files = join(app, "files");
    const executable = build.linux.executableName;
    const lib = join(files, "lib", appId);
    mkdirSync(dirname(lib), { recursive: true });
    cpSync(unpacked, lib, { recursive: true, verbatimSymlinks: true });
    const wrapper = join(files, "bin", executable);
    mkdirSync(dirname(wrapper), { recursive: true });
    writeFileSync(
      wrapper,
      `#!/bin/sh
export TMPDIR="$XDG_RUNTIME_DIR/app/$FLATPAK_ID"
export DATA_DIR="$XDG_DATA_HOME/omniroute"
exec zypak-wrapper "/app/lib/${appId}/${executable}" "$@"
`,
      { mode: 0o755 }
    );

    const desktopFile = join(files, "share", "applications", `${appId}.desktop`);
    mkdirSync(dirname(desktopFile), { recursive: true });
    writeFileSync(
      desktopFile,
      `[Desktop Entry]
Type=Application
Name=${productName}
Exec=${executable}
Icon=${appId}
Terminal=false
Categories=Utility;
`
    );
    execute("desktop-file-validate", [desktopFile]);
    const icon = join(files, "share", "icons", "hicolor", "512x512", "apps", `${appId}.png`);
    mkdirSync(dirname(icon), { recursive: true });
    copyFileSync(join(root, "electron", "assets", "icon.png"), icon);

    execute("flatpak", [
      "build-finish",
      `--command=${executable}`,
      "--socket=wayland",
      "--socket=fallback-x11",
      "--share=ipc",
      "--device=dri",
      "--share=network",
      "--talk-name=org.freedesktop.Notifications",
      app,
    ]);
    // Docker's build container is the isolation boundary for validation of the
    // checked-in icon. Flatpak runtime permissions come from build-finish above.
    execute("flatpak", [
      "build-export",
      "--disable-sandbox",
      "--no-update-summary",
      `--arch=${flatpakArch}`,
      repo,
      app,
      "stable",
    ]);
    execute("flatpak", ["build-bundle", `--arch=${flatpakArch}`, repo, artifact, appId, "stable"]);

    const checked = join(temporary, "verified-repo");
    execute("ostree", [`--repo=${checked}`, "init", "--mode=archive"]);
    execute("flatpak", ["build-import-bundle", checked, artifact]);
  });
}

function linuxInDocker(formats) {
  const arch = process.arch;
  if (process.platform !== "linux" || !Object.hasOwn(archs, arch))
    fail("Use a supported Linux build container.");
  if (formats.some((ext) => !linuxFormats.includes(ext)))
    fail("Unsupported Linux installer format.");
  const artifacts = "/artifacts";
  mkdirSync(artifacts);
  workDir("/tmp", "electron-installers-", (temporary) => {
    const targets = formats.filter((ext) => ext !== "flatpak");
    if (formats.includes("flatpak")) targets.push("dir");
    execute(
      "npm",
      [
        "--prefix",
        "electron",
        "run",
        "build:local",
        "--",
        "--linux",
        ...targets,
        `--${arch}`,
        `--config.directories.output=${temporary}`,
        `--config.linux.artifactName=${nameOf("${ext}", arch)}`,
      ],
      {
        env: { ...process.env, ELECTRON_TARGET_PLATFORM: "linux", ELECTRON_TARGET_ARCHS: arch },
      }
    );
    for (const ext of formats) {
      const source = join(temporary, nameOf(ext, arch));
      if (ext === "flatpak") {
        const unpacked = join(
          temporary,
          arch === "arm64" ? "linux-arm64-unpacked" : "linux-unpacked"
        );
        flatpakPackage(unpacked, source, arch);
      }
      checkArtifact(source, ext);
      copyFileSync(source, join(artifacts, nameOf(ext, arch)));
    }
  });
}

function main(target) {
  if (target === "linux-in-docker") return linuxInDocker(process.argv[3].split(","));
  const arch = selectedArch();
  const linux = linuxArch(arch);
  switch (target) {
    case "build-linux":
      checkDocker();
      return dockerServer(linux);
    case "build-all":
      checkMac(arch);
      checkDocker();
      focus(arch, ["dmg"], (output) => localMac(arch, output));
      dockerServer(linux);
      return focus(linux, ["AppImage", "deb"], (output) =>
        dockerPackages(linux, ["AppImage", "deb"], output)
      );
    case "build-mac":
    case "package-macos":
      checkMac(arch);
      return focus(arch, ["dmg"], (output) => localMac(arch, output));
    case "build-linux-desktop":
    case "package-deb":
    case "package-rpm":
    case "package-flatpak": {
      checkDocker();
      const formats =
        target === "build-linux-desktop" ? ["AppImage", "deb"] : [target.slice("package-".length)];
      return focus(linux, formats, (output) => dockerPackages(linux, formats, output));
    }
    case "package-brew": {
      const base = releaseBase();
      const directory = localDirectory(arch);
      return workDir(directory, ".cask-", (temporary) => {
        const file = join(temporary, `${caskName}.rb`);
        writeFileSync(file, cask(directory, arch, base));
        renameSync(file, join(directory, basename(file)));
        console.log(join(directory, basename(file)));
      });
    }
    case "packages": {
      const base = releaseBase();
      checkMac(arch);
      checkDocker();
      return stageRelease(arch, linux, base);
    }
    default:
      fail(`Unknown local build target: ${target}`);
  }
}

try {
  main(process.argv[2]);
} catch (error) {
  console.error(`[local-packages] ${error.message}`);
  process.exitCode = 1;
}
