import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

function makeResponse(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: async () => data,
    text: async () => JSON.stringify(data),
  } as Response;
}

async function captureStdout(fn: () => Promise<number>): Promise<{ output: string; code: number }> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    if (typeof chunk === "string") chunks.push(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const code = await fn();
    return { output: chunks.join(""), code };
  } finally {
    process.stdout.write = original;
  }
}

test("radar status is GET-only, read-only, and prints no secret", async () => {
  const originalFetch = globalThis.fetch;
  let method = "GET";
  let url = "";
  globalThis.fetch = (async (input, init) => {
    url = String(input);
    method = init?.method ?? "GET";
    return makeResponse({
      settings: { optIn: true },
      feeds: { catalog: { available: true, version: "2026.08.09.1", tier: "live" } },
    });
  }) as typeof fetch;
  try {
    const { runRadarStatusCommand } = await import("../../bin/cli/commands/radar.mjs");
    const result = await captureStdout(() => runRadarStatusCommand({ output: "json" }));
    assert.equal(result.code, 0);
    assert.match(url, /\/api\/radar\/status$/);
    assert.equal(method, "GET");
    assert.ok(!result.output.includes("omr_"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("radar sync posts only to the local aggregate route and prints per-feed results", async () => {
  const originalFetch = globalThis.fetch;
  let method = "";
  let url = "";
  globalThis.fetch = (async (input, init) => {
    url = String(input);
    method = init?.method ?? "GET";
    return makeResponse({
      catalog: { status: "updated", version: "2026.08.09.1" },
      referrals: { status: "stale" },
      offers: { status: "updated", version: "2026.08.09.1" },
      intel: { status: "stale" },
    });
  }) as typeof fetch;
  try {
    const { runRadarSyncCommand } = await import("../../bin/cli/commands/radar.mjs");
    const result = await captureStdout(() => runRadarSyncCommand({ output: "json" }));
    assert.equal(result.code, 0);
    assert.match(url, /\/api\/radar\/sync-all$/);
    assert.equal(method, "POST");
    const parsed = JSON.parse(result.output) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed).sort(), ["catalog", "intel", "offers", "referrals"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the CLI no longer registers hosted Radar commands", async () => {
  const { createProgram } = await import("../../bin/cli/program.mjs");
  const program = createProgram();
  assert.equal(program.commands.some((command) => command.name() === "radar"), false);
});

test("legacy Radar invocations fail locally without contacting the configured server", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(tmpdir(), "omniroute-retired-radar-cli-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.writeHead(403).end();
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const binary = path.resolve("bin/omniroute.mjs");
  const env = {
    ...process.env,
    CI: "1",
    HOME: dataDir,
    DATA_DIR: dataDir,
    OMNIROUTE_CLI_SKIP_DEFAULT_DATA_ENV: "1",
    OMNIROUTE_CLI_SKIP_REPO_ENV: "1",
    STORAGE_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  };
  for (const args of [["status"], ["sync"], ["star", "--status", "--json"]]) {
    await assert.rejects(
      promisify(execFile)(
        process.execPath,
        [binary, "--base-url", `http://127.0.0.1:${address.port}`, "radar", ...args],
        { cwd: dataDir, env, timeout: 120_000 }
      ),
      (error: { code?: unknown; stderr?: string }) => {
        assert.equal(error.code, 1);
        assert.match(
          error.stderr || "",
          /^error: (?:too many arguments[^\n]*radar|unknown (?:command ['"]radar['"]|option ['"]--status['"]))/im
        );
        return true;
      }
    );
  }
  assert.deepEqual(requests, []);
});
