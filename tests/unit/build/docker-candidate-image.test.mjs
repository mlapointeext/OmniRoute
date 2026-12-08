import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import { smoke } from "../../../scripts/ci/docker-candidate-smoke.mjs";

const image = `omniroute-candidate:${"a".repeat(40)}`;
const name = "omniroute-candidate-smoke";
const origin = "http://localhost:20128";
const cookie = `auth_token=${randomBytes(16).toString("hex")}`;

function loginResponse() {
  const headers = new Headers();
  headers.append("Set-Cookie", "locale=en; Path=/");
  headers.append("Set-Cookie", `${cookie}; Path=/; HttpOnly; SameSite=Lax`);
  return new Response(null, { status: 200, headers });
}

function dockerCredentials(args) {
  return args.filter((arg) => /^(JWT_SECRET|API_KEY_SECRET)=/.test(arg));
}

function fixture({ statuses = [200, loginResponse(), 200, 200, 400, 404, 401], logError } = {}) {
  const calls = [];
  const lines = [];
  const replies = [...statuses];
  let runArgs;
  let time = 0;
  const deps = {
    run(command, args) {
      assert.equal(command, "docker");
      calls.push(args);
      if (args[0] === "run") runArgs = args;
      if (args[0] === "logs") {
        return {
          status: 0,
          stdout: ["Container output", ...dockerCredentials(runArgs), cookie].join("\n"),
          stderr: logError,
        };
      }
      return { status: 0 };
    },
    async fetch(url, options) {
      const { method, headers, body } = options;
      calls.push({ url, method, headers, body: body && JSON.parse(body) });
      const status = replies.shift();
      if (status instanceof Response) return status;
      if (status !== undefined) return new Response(null, { status });
      throw new Error(`Connection failed while carrying ${cookie}`);
    },
    now: () => time,
    sleep: async (milliseconds) => {
      time += milliseconds;
    },
    log: (line) => lines.push(line),
  };
  return { calls, lines, deps };
}

function assertCleanup(calls) {
  assert.deepEqual(calls.at(-1), ["rm", "-f", name]);
}

test("smoke runs the container, probes, log scan and cleanup in order", async () => {
  const { deps, calls, lines } = fixture();
  const result = await smoke({ IMAGE: image }, deps);
  assert.equal(result.exitCode, 0);

  const [run, ...checks] = calls;
  const credentials = dockerCredentials(run);
  assert.equal(credentials.length, 2);
  assert.match(credentials[0], /^JWT_SECRET=[a-f0-9]{64}$/);
  assert.match(credentials[1], /^API_KEY_SECRET=[a-f0-9]{64}$/);
  assert.notEqual(credentials[0].split("=")[1], credentials[1].split("=")[1]);
  assert.deepEqual(run, [
    "run",
    "-d",
    "--name",
    name,
    "--network",
    "host",
    "-e",
    "PORT=20128",
    "-e",
    "DASHBOARD_PORT=20128",
    "-e",
    credentials[0],
    "-e",
    credentials[1],
    "-e",
    "INITIAL_PASSWORD=CHANGEME",
    "-e",
    "AUTH_COOKIE_SECURE=false",
    image,
  ]);
  assert.ok(!run.includes("-p") && !run.includes("--publish"));

  const json = { Origin: origin, "Content-Type": "application/json" };
  const authorized = { Origin: origin, Cookie: cookie };
  const authorizedJson = { ...json, Cookie: cookie };
  assert.deepEqual(checks, [
    { url: `${origin}/api/health`, method: "GET", headers: undefined, body: undefined },
    {
      url: `${origin}/api/auth/login`,
      method: "POST",
      headers: json,
      body: { password: "CHANGEME" },
    },
    {
      url: `${origin}/api/auth/passkey/credentials`,
      method: "GET",
      headers: authorized,
      body: undefined,
    },
    {
      url: `${origin}/api/auth/passkey/register/options`,
      method: "POST",
      headers: authorizedJson,
      body: { currentPassword: "CHANGEME" },
    },
    {
      url: `${origin}/api/auth/passkey/register/options`,
      method: "POST",
      headers: authorizedJson,
      body: {},
    },
    {
      url: `${origin}/api/auth/passkey/login/options`,
      method: "POST",
      headers: authorizedJson,
      body: {},
    },
    {
      url: `${origin}/api/auth/passkey/credentials`,
      method: "GET",
      headers: { Origin: origin },
      body: undefined,
    },
    ["logs", name],
    ["rm", "-f", name],
  ]);
  assert.equal(lines.length, 10);
  assert.equal(result.summary.length, lines.length);
  for (const value of [...credentials.map((arg) => arg.split("=")[1]), cookie.split("=")[1]]) {
    assert.ok(![...lines, ...result.summary].join("\n").includes(value));
  }
});

test("health timeout reports the last status and removes the container", async () => {
  const { deps, calls, lines } = fixture({ statuses: [503, 503] });
  const result = await smoke({ IMAGE: image, TIMEOUT_SECONDS: "2" }, deps);
  assert.equal(result.exitCode, 1);
  assert.match(lines[1], /^::error::.*GET \/api\/health.*timed out.*HTTP 503/);
  assert.deepEqual(
    calls.slice(1, 3).map(({ url }) => url),
    Array(2).fill(`${origin}/api/health`)
  );
  assert.deepEqual(calls.slice(3), [
    ["logs", name],
    ["rm", "-f", name],
  ]);
});

for (const [label, response] of [
  ["non-200", 403],
  ["missing cookie", 200],
]) {
  test(`login fails with ${label} and removes the container`, async () => {
    const { deps, calls, lines } = fixture({ statuses: [200, response] });
    const result = await smoke({ IMAGE: image }, deps);
    assert.equal(result.exitCode, 1);
    assert.match(lines[2], new RegExp(`^::error::.*POST /api/auth/login.*HTTP ${response}`));
    assert.deepEqual(calls.slice(3), [
      ["logs", name],
      ["rm", "-f", name],
    ]);
  });
}

for (const status of [500, 403]) {
  test(`probe fails on HTTP ${status} and still runs the remaining checks`, async () => {
    const { deps, calls, lines } = fixture({
      statuses: [200, loginResponse(), status, 200, 400, 200, 401],
    });
    const result = await smoke({ IMAGE: image }, deps);
    assert.equal(result.exitCode, 1);
    assert.match(
      lines[3],
      new RegExp(`^::error::.*GET /api/auth/passkey/credentials.*HTTP ${status}`)
    );
    assert.match(lines[6], /^PASS .*passkey\/login\/options.*HTTP 200/);
    assert.match(lines[7], /^PASS .*without cookie.*HTTP 401/);
    assert.deepEqual(calls.at(-2), ["logs", name]);
    assertCleanup(calls);
  });
}

test("a module error in Docker stderr fails without echoing the log", async () => {
  const { deps, calls, lines } = fixture({
    logError: `module_not_found in output containing ${cookie}`,
  });
  const result = await smoke({ IMAGE: image }, deps);
  assert.equal(result.exitCode, 1);
  assert.match(lines.at(-2), /^::error::.*Docker log scan.*module-loading error/);
  assert.ok(![...lines, ...result.summary].join("\n").includes(cookie));
  assertCleanup(calls);
});

test("missing IMAGE fails before any Docker or HTTP call", async () => {
  const { deps, calls, lines } = fixture();
  assert.equal((await smoke({}, deps)).exitCode, 1);
  assert.match(lines[0], /^::error::.*IMAGE is required/);
  assert.deepEqual(calls, []);
});

test("a throwing Docker runner still triggers cleanup and hides its argv", async () => {
  const { deps, calls, lines } = fixture();
  const run = deps.run;
  deps.run = (command, args) => {
    const reply = run(command, args);
    if (args[0] === "run") throw new Error(args.join(" "));
    return reply;
  };
  const result = await smoke({ IMAGE: image }, deps);
  assert.equal(result.exitCode, 1);
  assertCleanup(calls);
  assert.equal(calls.length, 2);
  for (const arg of dockerCredentials(calls[0])) {
    assert.ok(![...lines, ...result.summary].join("\n").includes(arg.split("=")[1]));
  }
});
