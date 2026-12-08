import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const SMOKE = "scripts/ci/platform-install-smoke.mjs";
const ROOT = new URL("../../../", import.meta.url);
const loadSmoke = () => import(new URL(SMOKE, ROOT));

const expectedNodeOutput = JSON.stringify(["1", "x y", process.execPath]);
const success = (stdout) => ({ status: 0, stdout, stderr: "" });

test("passes literal assignments to the child and runs both CLI version checks shell-free", async () => {
  const { runPlatformInstallSmoke } = await loadSmoke();
  const calls = [];
  const lines = [];
  const exitCode = await runPlatformInstallSmoke({
    platform: "win32",
    loadFsevents: () => assert.fail("fsevents should only load on macOS"),
    spawn: (executable, args, options) => {
      calls.push(args.slice(1));
      assert.equal(executable, process.execPath);
      assert.match(args[0], /scripts[/\\]dev[/\\]with-env\.mjs$/);
      assert.equal(options.shell, false);
      assert.ok(options.timeout > 0);
      if (args[3] === "node") {
        const path = Object.keys(options.env).find((key) => key.toLowerCase() === "path");
        assert.equal(options.env[path], "");
        return success(expectedNodeOutput);
      }
      return success("1.2.3\n");
    },
    log: (line) => lines.push(JSON.parse(line)),
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(calls[0].slice(0, 4), ["SMOKE_A=1", "SMOKE_B=x y", "node", "-e"]);
  assert.deepEqual(calls.slice(1), [
    ["SMOKE_A=1", "npm", "--version"],
    ["SMOKE_A=1", "c8", "--version"],
  ]);
  assert.deepEqual(lines, [
    { check: "with-env-node", status: "PASS" },
    { check: "with-env-npm", status: "PASS" },
    { check: "with-env-c8", status: "PASS" },
  ]);
});

test("fails on incorrect child values and process errors while reporting every check", async () => {
  const { runPlatformInstallSmoke } = await loadSmoke();
  const lines = [];
  const exitCode = await runPlatformInstallSmoke({
    platform: "linux",
    spawn: (_executable, args) => {
      if (args[3] === "node") return success(JSON.stringify(["1", "wrong", "wrong-node"]));
      if (args[2] === "npm") return { status: 23, stderr: "npm could not run" };
      return { error: new Error("spawnSync timed out") };
    },
    log: (line) => lines.push(JSON.parse(line)),
  });

  assert.equal(exitCode, 1);
  assert.deepEqual(
    lines.map(({ check, status }) => [check, status]),
    [
      ["with-env-node", "FAIL"],
      ["with-env-npm", "FAIL"],
      ["with-env-c8", "FAIL"],
    ]
  );
  assert.match(lines[0].error, /SMOKE_A, SMOKE_B and process\.execPath/);
  assert.match(lines[1].error, /23.*npm could not run/);
  assert.match(lines[2].error, /spawnSync timed out/);
});

test("on macOS a watched file is created and the watcher stops before directory cleanup", async () => {
  const { runPlatformInstallSmoke } = await loadSmoke();
  const lines = [];
  let watchedDirectory;
  let stopped = false;
  const exitCode = await runPlatformInstallSmoke({
    platform: "darwin",
    loadFsevents: () => ({
      watch(directory, onEvent) {
        watchedDirectory = directory;
        setImmediate(() => onEvent(join(directory, "probe.txt")));
        return async () => {
          assert.ok(existsSync(join(directory, "probe.txt")));
          stopped = true;
        };
      },
    }),
    spawn: (_executable, args) => success(args[3] === "node" ? expectedNodeOutput : "1.2.3"),
    log: (line) => lines.push(JSON.parse(line)),
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(
    lines.find(({ check }) => check === "fsevents"),
    { check: "fsevents", status: "PASS" }
  );
  assert.ok(stopped);
  assert.equal(existsSync(watchedDirectory), false);
});

test("on macOS an unrelated event cannot satisfy the smoke and the timeout cleans up", async () => {
  const { runPlatformInstallSmoke } = await loadSmoke();
  const lines = [];
  let watchedDirectory;
  let stopped = false;
  const exitCode = await runPlatformInstallSmoke({
    platform: "darwin",
    timeoutMs: 5,
    loadFsevents: () => ({
      watch(directory, onEvent) {
        watchedDirectory = directory;
        onEvent(join(directory, "unrelated.txt"));
        return () => {
          stopped = true;
        };
      },
    }),
    spawn: (_executable, args) => success(args[3] === "node" ? expectedNodeOutput : "1.2.3"),
    log: (line) => lines.push(JSON.parse(line)),
  });

  assert.equal(exitCode, 1);
  const event = lines.find(({ check }) => check === "fsevents");
  assert.equal(event.status, "FAIL");
  assert.match(event.error, /Timed out after 5 ms waiting for fsevents.*probe\.txt/);
  assert.ok(stopped);
  assert.equal(existsSync(watchedDirectory), false);
});
