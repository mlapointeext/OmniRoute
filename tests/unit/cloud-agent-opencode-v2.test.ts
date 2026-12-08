import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { makeManagementSessionRequest } from "../helpers/managementSession.ts";
import { createApiKey } from "../../src/lib/db/apiKeys.ts";
import { updateSettings } from "../../src/lib/db/settings.ts";
import { getDbInstance, resetDbInstance } from "../../src/lib/db/core.ts";
import * as collection from "../../src/app/api/v1/agents/tasks/route.ts";
import * as item from "../../src/app/api/v1/agents/tasks/[id]/route.ts";

const base = "http://localhost/api/v1/agents/tasks";
const sessionId = "ses_isolated2026";
const workspace = "/fixture/a workspace";
const creation = {
  providerId: "opencode-v2",
  prompt: "Run the unit tests",
  source: { repoName: "fixtures/test", repoUrl: "https://example.com/fixtures/test" },
};
const session = { data: { id: sessionId, agent: "plan", location: { directory: workspace } } };
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
async function authenticated(
  url: string,
  method: string,
  body?: Record<string, unknown>,
  headers?: HeadersInit
) {
  return (await makeManagementSessionRequest(url, { method, body, headers })) as Parameters<
    typeof collection.POST
  >[0];
}

test("pending OpenCode prompt identity distinguishes different JSON strings", async () => {
  const { hashOpencodePrompt } = await import("../../src/lib/cloudAgent/agents/opencodeV2.ts");
  // Both become U+FFFD with a plain UTF-8 encoding; their JSON bodies are distinct.
  assert.notEqual(hashOpencodePrompt("\uD800"), hashOpencodePrompt("\uFFFD"));
});

test("OpenCode v2 task routes constrain the workspace and confirm upstream cancellation", async (t) => {
  const calls: string[] = [];
  let busy = false;
  let actualWorkspace = workspace;
  let interruptAccepted = false;
  const submitted: string[] = [];
  let dropPromptReply = false;
  let rejectPrompt = false;
  let dropDeleteReply = false;
  let sessionExists = true;
  const fixturePassword = randomBytes(18).toString("hex");
  let messages: unknown[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const url = new URL(request.url!, "http://fixture");
    const key = `${request.method} ${url.pathname}`;
    calls.push(key);
    response.setHeader("content-type", "application/json");
    if (
      request.headers.authorization !==
      `Basic ${Buffer.from(`opencode:${fixturePassword}`).toString("base64")}`
    ) {
      response.writeHead(401).end("{}");
      return;
    }
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    let data: unknown;
    switch (key) {
      case "POST /api/session":
        assert.deepEqual(body, {
          title: creation.source.repoName,
          agent: "plan",
          location: { directory: workspace },
        });
        sessionExists = true;
        data = session;
        break;
      case `GET /api/session/${sessionId}`:
        if (!sessionExists) {
          response.writeHead(404).end("{}");
          return;
        }
        data = { data: { ...session.data, location: { directory: actualWorkspace } } };
        break;
      case `DELETE /api/session/${sessionId}`:
        sessionExists = false;
        if (dropDeleteReply) {
          dropDeleteReply = false;
          response.destroy();
        } else {
          response.writeHead(204).end();
        }
        return;
      case `POST /api/session/${sessionId}/prompt`: {
        if (rejectPrompt) {
          response.destroy();
          return;
        }
        const promptId = body.id;
        assert.match(promptId, /^msg_/);
        assert.ok(
          getDbInstance()
            .prepare(
              "SELECT id FROM cloud_agent_tasks WHERE external_id = ? AND json_extract(options, '$.promptId') = ?"
            )
            .get(sessionId, promptId),
          "the local session and prompt ID exist before upstream admission"
        );
        if (!submitted.includes(promptId)) {
          submitted.push(promptId);
          busy = true;
        }
        if (dropPromptReply) {
          dropPromptReply = false;
          response.destroy();
          return;
        }
        data = { data: { id: promptId, sessionID: sessionId } };
        break;
      }
      case "GET /api/session/active":
        data = { data: busy ? { [sessionId]: { type: "running" } } : {} };
        break;
      case `GET /api/session/${sessionId}/message`:
        assert.equal(url.searchParams.get("order"), "desc");
        data = { data: messages, cursor: {} };
        break;
      case `POST /api/session/${sessionId}/interrupt`:
        assert.equal(url.searchParams.get("resume"), "false");
        if (interruptAccepted) busy = false;
        data = { interrupted: interruptAccepted };
        break;
      case "GET /api/agent":
        assert.equal(url.searchParams.get("location[directory]"), workspace);
        data = {
          location: { directory: workspace },
          data: [{ id: "plan", mode: "primary", hidden: false }],
        };
        break;
      default:
        response.writeHead(404).end("{}");
        return;
    }
    response.end(JSON.stringify(data));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    resetDbInstance();
  });
  for (const [key, value] of Object.entries({
    API_KEY_SECRET: randomBytes(32).toString("hex"),
    JWT_SECRET: randomBytes(32).toString("hex"),
    OMNIROUTE_OPENCODE_AGENT_ENABLED: "true",
    OMNIROUTE_OPENCODE_AGENT_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    OMNIROUTE_OPENCODE_AGENT_PASSWORD: fixturePassword,
    OMNIROUTE_OPENCODE_AGENT_DIRECTORY: workspace,
    OMNIROUTE_OPENCODE_AGENT_REPO_NAME: creation.source.repoName,
    OMNIROUTE_OPENCODE_AGENT_REPO_URL: creation.source.repoUrl,
    OMNIROUTE_OPENCODE_AGENT_NAME: "plan",
  })) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  await updateSettings({ requireLogin: false });

  assert.equal(
    (
      await collection.POST(
        new Request(base, {
          method: "POST",
          body: JSON.stringify(creation),
        }) as Parameters<typeof collection.POST>[0]
      )
    ).status,
    401
  );
  const automation = await createApiKey("OpenCode test automation", "open-code", ["manage"]);
  const machineHeaders = { authorization: `Bearer ${automation.key}` };
  assert.equal(
    (
      await collection.POST(
        new Request(base, {
          method: "POST",
          headers: machineHeaders,
          body: JSON.stringify(creation),
        }) as Parameters<typeof collection.POST>[0]
      )
    ).status,
    403
  );
  assert.equal(
    (
      await collection.POST(
        await authenticated(base, "POST", creation, {
          origin: "https://other.test",
          "sec-fetch-site": "cross-site",
        })
      )
    ).status,
    403
  );
  for (const invalid of [
    { ...creation, directory: "/other" },
    { ...creation, externalId: "ses_someone_else" },
    { ...creation, source: { ...creation.source, repoUrl: "https://elsewhere.test" } },
    { ...creation, source: { ...creation.source, branch: "feature/user" } },
    { ...creation, options: { environment: {} } },
    { ...creation, options: { autoCreatePr: true } },
    { ...creation, options: { planApprovalRequired: true } },
  ]) {
    assert.equal((await collection.POST(await authenticated(base, "POST", invalid))).status, 400);
  }
  process.env.OMNIROUTE_OPENCODE_AGENT_ENABLED = "false";
  assert.equal((await collection.POST(await authenticated(base, "POST", creation))).status, 503);
  process.env.OMNIROUTE_OPENCODE_AGENT_ENABLED = "true";
  assert.deepEqual(calls, []);

  const created = await collection.POST(await authenticated(base, "POST", creation));
  assert.equal(created.status, 201, JSON.stringify(await created.clone().json()));
  const {
    data: { id, externalId, options },
  } = await created.json();
  assert.match(id, /^task_/);
  assert.equal(externalId, undefined);
  assert.deepEqual(options, {});
  const successfulCalls = calls.length;
  process.env.OMNIROUTE_OPENCODE_AGENT_DIRECTORY = "/repointed";
  assert.equal((await item.GET(await authenticated(`${base}/${id}`, "GET"), ctx(id))).status, 409);
  process.env.OMNIROUTE_OPENCODE_AGENT_DIRECTORY = workspace;
  assert.equal(
    calls.length,
    successfulCalls,
    "a configuration change must not redirect task traffic"
  );
  actualWorkspace = "/different-upstream-workspace";
  assert.equal(
    (await item.POST(await authenticated(`${base}/${id}`, "POST", { action: "cancel" }), ctx(id)))
      .status,
    409
  );
  assert.equal(calls.at(-1), `GET /api/session/${sessionId}`);
  actualWorkspace = workspace;
  assert.equal(
    (await (await collection.GET(new Request(base) as Parameters<typeof collection.GET>[0])).json())
      .data.length,
    0
  );
  assert.deepEqual(
    await (
      await collection.GET(
        new Request(base + "?provider=opencode-v2", {
          headers: machineHeaders,
        }) as Parameters<typeof collection.GET>[0]
      )
    ).json(),
    { data: [] }
  );
  assert.equal(
    (await item.GET(new Request(`${base}/${id}`) as Parameters<typeof item.GET>[0], ctx(id)))
      .status,
    401
  );
  assert.equal(
    (await item.GET(await authenticated(`${base}/${sessionId}`, "GET"), ctx(sessionId))).status,
    404
  );
  assert.equal(
    (
      await collection.DELETE(
        new Request(`${base}?id=${id}`, { method: "DELETE" }) as Parameters<
          typeof collection.DELETE
        >[0]
      )
    ).status,
    401
  );
  assert.equal(
    (await item.DELETE(await authenticated(`${base}/${id}`, "DELETE"), ctx(id))).status,
    409
  );
  assert.equal(
    (await item.POST(await authenticated(`${base}/${id}`, "POST", { action: "approve" }), ctx(id)))
      .status,
    400
  );
  assert.equal(
    (
      await item.POST(
        await authenticated(`${base}/${id}`, "POST", { action: "cancel", resume: true }),
        ctx(id)
      )
    ).status,
    400
  );
  assert.equal(
    (await item.POST(await authenticated(`${base}/${id}`, "POST", { action: "cancel" }), ctx(id)))
      .status,
    409
  );
  assert.equal(busy, true);

  busy = false;
  messages = [
    { id: "msg_idle", type: "idle", time: { created: 4000 }, outcome: "succeeded" },
    {
      id: "msg_assistant",
      type: "assistant",
      time: { created: 3000 },
      content: [
        { type: "reasoning", text: "not displayed" },
        { type: "text", text: "All tests passed" },
      ],
    },
    { id: submitted[0], type: "user", time: { created: 2000 }, text: creation.prompt },
  ];
  const status = await item.GET(await authenticated(`${base}/${id}`, "GET"), ctx(id));
  const { data: completed } = await status.json();
  assert.equal(completed.status, "completed");
  assert.equal(completed.result.summary, "All tests passed");
  assert.equal(
    completed.activities.some((activity: { content: string }) =>
      activity.content.includes("not displayed")
    ),
    false
  );

  const followUp = async (message = "Check formatting too") =>
    item.POST(
      await authenticated(`${base}/${id}`, "POST", { action: "message", message }),
      ctx(id)
    );

  dropPromptReply = true;
  const lostReply = await followUp();
  assert.equal(lostReply.status, 202, "an admitted prompt with a lost reply stays tracked");
  assert.equal((await lostReply.json()).data.status, "running");
  assert.equal((await followUp("A different follow-up")).status, 409);
  assert.equal(submitted.length, 2);

  const db = getDbInstance();
  db.exec(`
    CREATE TRIGGER fixture_reject_prompt_ack
    BEFORE UPDATE OF options ON cloud_agent_tasks
    WHEN json_extract(OLD.options, '$.pendingHash') IS NOT NULL
      AND json_extract(NEW.options, '$.pendingHash') IS NULL
    BEGIN
      SELECT RAISE(ABORT, 'fixture acknowledgement error');
    END
  `);
  try {
    const writeFailed = await followUp();
    assert.equal(
      writeFailed.status,
      202,
      "an acknowledged prompt remains recoverable if storage fails"
    );
    assert.equal(submitted.length, 2, "an explicit retry uses the original prompt ID");
  } finally {
    db.exec("DROP TRIGGER fixture_reject_prompt_ack");
  }
  const acknowledged = await followUp();
  assert.equal(acknowledged.status, 200);
  assert.equal((await acknowledged.json()).data.status, "running");
  assert.equal(submitted.length, 2);
  busy = false;
  const waiting = await item.GET(await authenticated(`${base}/${id}`, "GET"), ctx(id));
  assert.equal(
    (await waiting.json()).data.status,
    "running",
    "old idle must not settle a newly admitted follow-up"
  );

  busy = true;
  interruptAccepted = true;
  const cancelled = await item.POST(
    await authenticated(`${base}/${id}`, "POST", { action: "cancel" }),
    ctx(id)
  );
  assert.equal(cancelled.status, 200);
  assert.equal((await cancelled.json()).data.status, "cancelled");
  assert.equal(busy, false);
  const cancelledAgain = await item.GET(await authenticated(`${base}/${id}`, "GET"), ctx(id));
  assert.equal((await cancelledAgain.json()).data.status, "cancelled");
  assert.equal(
    (
      await item.POST(
        await authenticated(`${base}/${id}`, "POST", { action: "message", message: "restart" }),
        ctx(id)
      )
    ).status,
    409
  );
  rejectPrompt = true;
  dropDeleteReply = true;
  interruptAccepted = false;
  const before = submitted.length;
  const unadmitted = await collection.POST(await authenticated(base, "POST", creation));
  assert.equal(unadmitted.status, 202);
  const unadmittedId = (await unadmitted.json()).data.id as string;
  const unadmittedRoute = `${base}/${unadmittedId}`;
  const discard = async () =>
    item.POST(
      await authenticated(unadmittedRoute, "POST", { action: "cancel" }),
      ctx(unadmittedId)
    );

  const lostDelete = await discard();
  assert.equal(lostDelete.status, 502, "do not claim cancellation without a confirmed fence");
  assert.equal(sessionExists, false, "the old session cannot accept a delayed prompt");
  const discarded = await discard();
  assert.equal(discarded.status, 200);
  assert.equal((await discarded.json()).data.status, "cancelled");
  assert.equal(submitted.length, before, "cancelling an unadmitted prompt never sends it");
});
