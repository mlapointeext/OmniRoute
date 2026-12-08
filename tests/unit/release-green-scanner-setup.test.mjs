import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));
const posix = { skip: process.platform === "win32" };

// Exercise the real installer and checker, substituting only external processes.
function prepare(scenario = "complete") {
  const sandbox = mkdtempSync(join(tmpdir(), "release-green-scanners-"));
  try {
    const bin = join(sandbox, "external-tools");
    mkdirSync(bin);
    const executable = (name, source) =>
      writeFileSync(join(bin, name), `#!${process.execPath}\n${source}`, { mode: 0o755 });
    executable("uname", 'console.log(process.argv[2] === "-s" ? "Linux" : "x86_64");');
    executable("sleep", "process.exit(0);");
    executable(
      "gh",
      `
      const fs = require("node:fs");
      const args = process.argv.slice(2);
      const log = process.env.QG_DOWNLOAD_LOG;
      const attempts = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\\n").length : 0;
      fs.appendFileSync(log, JSON.stringify(args) + "\\n");
      if (args.slice(0, 3).join(" ") !== "release download v1.7.12" ||
          args[args.indexOf("--repo") + 1] !== "rhysd/actionlint" ||
          args[args.indexOf("--pattern") + 1] !== "actionlint_1.7.12_linux_amd64.tar.gz" ||
          process.env.GH_TOKEN !== "fixture-token") process.exit(9);
      if (process.env.QG_SCENARIO === "download-failed" ||
          (process.env.QG_SCENARIO === "retry-download" && attempts < 2)) process.exit(22);
      fs.writeFileSync(args[args.indexOf("--output") + 1], "external archive fixture");
    `
    );
    executable(
      "curl",
      `
      const fs = require("node:fs");
      const args = process.argv.slice(2);
      if (process.env.QG_SCENARIO === "download-failed") process.exit(22);
      const url = args.at(-1);
      if (![
        "https://github.com/zizmorcore/zizmor/releases/download/v1.25.2/zizmor-x86_64-unknown-linux-gnu.tar.gz"
      ].includes(url)) process.exit(23);
      fs.writeFileSync(args[args.indexOf("--output") + 1], "external archive fixture");
    `
    );
    executable(
      "sha256sum",
      `
      const fs = require("node:fs");
      const input = fs.readFileSync(0, "utf8");
      if (process.argv[2] !== "--check" || !/^(8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8|aa1facd105f0d83fe5c55b1adcd9d7417de5d83aa27471f91dc0b66cf3803577)  /m.test(input)) process.exit(9);
      process.exit(process.env.QG_SCENARIO === "invalid-download" ||
        (process.env.QG_SCENARIO === "invalid-zizmor" && input.includes("zizmor.tar.gz")) ? 1 : 0);
    `
    );
    executable(
      "tar",
      `
      const fs = require("node:fs"), path = require("node:path");
      const args = process.argv.slice(2);
      const name = args.at(-1);
      if (!["actionlint", "zizmor"].includes(name)) process.exit(9);
      if (process.env.QG_SCENARIO === "missing-binary" && name === "zizmor") process.exit(0);
      const wrong = process.env.QG_SCENARIO === "wrong-version" ||
        (process.env.QG_SCENARIO === "wrong-zizmor" && name === "zizmor");
      const version = wrong ? "0.0.1" : name === "actionlint" ? "1.7.12" : "1.25.2";
      const body = name === "actionlint"
        ? 'if (process.argv.includes("-version")) console.log(' + JSON.stringify(version + "\\nbuilt for testing") + ');'
        : 'console.log(process.argv.includes("--version") ? ' + JSON.stringify("zizmor " + version) + ' : "[]");';
      fs.writeFileSync(path.join(args[args.indexOf("-C") + 1], name), "#!" + process.execPath + "\\n" + body, {mode:0o755});
    `
    );
    const pathFile = join(sandbox, "github-path");
    writeFileSync(pathFile, "");
    mkdirSync(join(sandbox, ".github/workflows"), { recursive: true });
    writeFileSync(
      join(sandbox, ".github/workflows/fixture.yml"),
      "name: Fixture\non: push\njobs: {}\n"
    );
    mkdirSync(join(sandbox, "config/quality"), { recursive: true });
    writeFileSync(
      join(sandbox, "config/quality/quality-baseline.json"),
      '{"metrics":{"zizmorFindings":{"value":233}}}'
    );
    const env = {
      ...process.env,
      PATH: `${bin}:/usr/bin:/bin`,
      GITHUB_PATH: pathFile,
      RUNNER_TEMP: sandbox,
      QG_SCENARIO: scenario,
      GH_TOKEN: "fixture-token",
      QG_DOWNLOAD_LOG: join(sandbox, "download-log"),
    };
    const setupResult = spawnSync("/bin/bash", [join(root, "scripts/ci/install-workflow-scanners.sh")], {
      cwd: sandbox,
      env,
      encoding: "utf8",
      timeout: 15000,
    });
    const publishedPath = readFileSync(pathFile, "utf8").trim();
    const audit =
      setupResult.status === 0
        ? spawnSync(
            process.execPath,
            [join(root, "scripts/check/check-workflows.mjs"), "--ratchet", "--quiet"],
            {
              cwd: sandbox,
              env: { ...env, PATH: `${publishedPath}:${env.PATH}` },
              encoding: "utf8",
              timeout: 15000,
            }
          )
        : null;
    const downloads = readFileSync(env.QG_DOWNLOAD_LOG, "utf8").trim().split("\n");
    return { setup: setupResult, publishedPath, audit, downloads };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

test("an invalid download cannot publish a scanner path or start an audit", posix, () => {
  const result = prepare("invalid-download");
  assert.notEqual(result.setup.status, 0);
  assert.equal(result.publishedPath, "");
  assert.equal(result.audit, null);
});

test("a wrong scanner version cannot be reused as installed tooling", posix, () => {
  const result = prepare("wrong-version");
  assert.notEqual(result.setup.status, 0);
  assert.equal(result.publishedPath, "");
  assert.equal(result.audit, null);
});

for (const scenario of ["download-failed", "invalid-zizmor", "wrong-zizmor", "missing-binary"]) {
  test(`setup failure (${scenario}) leaves no scanner path or audit`, posix, () => {
    const result = prepare(scenario);
    assert.notEqual(result.setup.status, 0);
    assert.equal(result.publishedPath, "");
    assert.equal(result.audit, null);
  });
}

test("a transient release API failure retries the same pinned asset", posix, () => {
  const result = prepare("retry-download");
  assert.equal(result.setup.status, 0, result.setup.stdout + result.setup.stderr);
  assert.equal(result.downloads.length, 3);
  assert.equal(result.audit.status, 0, result.audit.stdout + result.audit.stderr);
});

test("release download failures stop after three attempts without publishing PATH", posix, () => {
  const result = prepare("download-failed");
  assert.equal(result.downloads.length, 3);
  assert.notEqual(result.setup.status, 0);
  assert.equal(result.publishedPath, "");
  assert.equal(result.audit, null);
});
