import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

test("legacy Cloud Sync settings and the CLI update command do not contact a server", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "omniroute-offline-fork-"));
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    req.resume();
    res.writeHead(403, { "Content-Type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { force: true, recursive: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const fixture = `http://127.0.0.1:${address.port}`;
  const childEnv = {
    ...process.env,
    HOME: home,
    DATA_DIR: home,
    CLOUD_URL: fixture,
    npm_config_registry: fixture,
    npm_config_fetch_retries: "0",
    npm_config_update_notifier: "false",
    CI: "1",
  };

  // Confirm the listener catches even a refused request.
  assert.equal((await fetch(`${fixture}/capture-check`)).status, 403);
  assert.deepEqual(requests.splice(0), ["/capture-check"]);

  await t.test("a saved cloud opt-in cannot upload configuration", async () => {
    await execFileAsync(
      process.execPath,
      [
        "--import",
        "tsx/esm",
        "--input-type=module",
        "-e",
        `const { updateSettings, getSettings } = await import("./src/lib/db/settings.ts");
         await updateSettings({ cloudEnabled: true, setupComplete: true });
         const { syncToCloud } = await import("./src/lib/cloudSync.ts");
         await syncToCloud("legacy-fixture");
         if (!(await getSettings()).setupComplete) process.exit(3);
         process.exit(0);`,
      ],
      { env: childEnv, timeout: 120_000 }
    );
    assert.deepEqual(requests.splice(0), []);
  });

  await t.test("the old CLI update flags cannot start npm", async () => {
    await assert.rejects(
      execFileAsync(
        process.execPath,
        [
          "bin/omniroute.mjs",
          "update",
          "--check",
          "--apply",
          "--changelog",
          "--dry-run",
          "--no-backup",
          "--yes",
          "--rollback-on-failure",
        ],
        { env: childEnv, timeout: 120_000 }
      ),
      { code: 1, stdout: /install.*local.*artifact/i }
    );
    assert.deepEqual(requests.splice(0), []);
  });
});

test("ordinary model listing uses cached models without asking an anonymous provider", async () => {
  const data = await mkdtemp(join(tmpdir(), "omniroute-offline-catalog-"));
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "--import",
      "tsx/esm",
      "--input-type=module",
      "-e",
      `const { aiHordeImageCatalog } = await import("./open-sse/services/aihordeImageCatalog.ts");
       const { getUnifiedModelsResponse } = await import("./src/app/api/v1/models/catalog.ts");
       let calls = 0;
       aiHordeImageCatalog.setFetch(async () => {
         calls++;
         return Response.json([]);
       });
       const response = await getUnifiedModelsResponse(new Request("http://localhost/api/v1/models"));
       if (response.status !== 200) process.exit(3);
       process.stdout.write("catalog-fetches=" + calls + "\\n", () => process.exit(0));`,
    ],
    { env: { ...process.env, DATA_DIR: data }, timeout: 120_000 }
  ).finally(() => rm(data, { force: true, recursive: true }));
  assert.match(stdout, /catalog-fetches=0\b/);
});

test("provider identity getters use bundled pins in a plain production process", async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "--import",
      "tsx/esm",
      "--input-type=module",
      "-e",
      `delete process.env.NODE_TEST_CONTEXT;
       delete process.env.CLAUDE_CODE_CLIENT_VERSION;
       delete process.env.GITHUB_COPILOT_CLI_VERSION;
       delete process.env.CODEX_CLIENT_VERSION;
       let calls = 0;
       globalThis.fetch = async () => {
         calls++;
         return Response.json({}, { status: 403 });
       };
       const { getClaudeCodeClientVersion, CLAUDE_CODE_CLIENT_VERSION } =
         await import("./src/shared/constants/claudeCodeClient.ts");
       const { getGitHubCopilotCliVersion, GITHUB_COPILOT_CLI_VERSION } =
         await import("./open-sse/config/providerHeaderProfiles.ts");
       const { getCodexClientVersion, DEFAULT_CODEX_CLIENT_VERSION } =
         await import("./open-sse/config/codexClient.ts");
       const expected = [CLAUDE_CODE_CLIENT_VERSION, GITHUB_COPILOT_CLI_VERSION, DEFAULT_CODEX_CLIENT_VERSION];
       const values = [getClaudeCodeClientVersion(), getGitHubCopilotCliVersion(), getCodexClientVersion()];
       if (JSON.stringify(values) !== JSON.stringify(expected)) process.exit(3);
       process.env.CLAUDE_CODE_CLIENT_VERSION = "1.2.3";
       process.env.GITHUB_COPILOT_CLI_VERSION = "1.2.3";
       process.env.CODEX_CLIENT_VERSION = "1.2.3";
       if (![getClaudeCodeClientVersion(), getGitHubCopilotCliVersion(), getCodexClientVersion()]
         .every((version) => version === "1.2.3")) process.exit(4);
       console.log("provider-version-fetches=" + calls);`,
    ],
    { env: { ...process.env, NODE_ENV: "production" }, timeout: 120_000 }
  );
  assert.match(stdout, /provider-version-fetches=0\b/);
});
