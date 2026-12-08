import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createChatPipelineHarness } from "../integration/_chatPipelineHarness.ts";

const harness = await createChatPipelineHarness("opencode-v2-outer-combo-timeout");
const primary = "big-pickle";
const secondary = "space-bunny-free";
const originalUrl = process.env.OPENCODE_SERVER_URL;

test.after(async () => {
  if (originalUrl === undefined) delete process.env.OPENCODE_SERVER_URL;
  else process.env.OPENCODE_SERVER_URL = originalUrl;
  await harness.cleanup();
});

const scenarios = [
  { slow: "generation", stream: false, safetyLatch: false },
  { slow: "model", stream: false, safetyLatch: false },
  { slow: "generation", stream: false, safetyLatch: true },
  { slow: "model", stream: false, safetyLatch: true },
  { slow: "generation", stream: true, safetyLatch: false },
  { slow: "generation", stream: true, safetyLatch: true },
  { slow: "generation", stream: false, safetyLatch: false, nested: true },
  { slow: "generation", stream: false, safetyLatch: true, nested: true },
  { slow: "generation", stream: true, safetyLatch: false, nested: true },
  { slow: "generation", stream: true, safetyLatch: true, nested: true },
];

for (const { slow, stream, safetyLatch, nested = false } of scenarios) {
  test(`OpenCode v2 combo timeout during ${slow} (stream=${stream}, safety=${safetyLatch}, nested=${nested})`, async () => {
    const originalSafetyLatch = process.env.PROVIDER_SAFETY_STOPS_TERMINAL;
    process.env.PROVIDER_SAFETY_STOPS_TERMINAL = String(safetyLatch);
    await harness.resetStorage();
    let modelLookups = 0;
    const posts: string[] = [];
    const server = createServer(async (request, response) => {
      let status = 200;
      let body: object;
      let delay = 0;
      switch (request.url?.split("?")[0]) {
        case "/api/info":
          body = { version: "2.2.7" };
          break;
        case "/api/model":
          modelLookups++;
          if (slow === "model" && modelLookups === 1) delay = 1_800;
          body = { data: [primary, secondary].map((id) => ({ id, providerID: "test", name: id })) };
          break;
        case "/api/experimental/generate/text": {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(chunk);
          const payload = JSON.parse(Buffer.concat(chunks).toString()) as { model: { id: string } };
          posts.push(payload.model.id);
          if (slow === "generation" && payload.model.id === primary) delay = 1_800;
          body = { data: { text: "fallback answered" } };
          break;
        }
        default:
          status = 404;
          body = {};
      }
      const reply = () => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      if (delay) setTimeout(reply, delay).unref();
      else reply();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    process.env.OPENCODE_SERVER_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await harness.seedConnection("opencode-server");
      const config = { targetTimeoutMs: 1_000, maxRetries: 0, retryDelayMs: 0, fallbackDelayMs: 0 };
      const primaryModel = `opencode-server/${primary}`;
      const childName = "opencode-deadline-child";
      if (nested) {
        await harness.combosDb.createCombo({
          name: childName,
          strategy: "priority",
          models: [primaryModel],
          config,
        });
      }
      await harness.combosDb.createCombo({
        name: "opencode-deadline",
        strategy: "priority",
        models: [
          nested ? { kind: "combo-ref", comboName: childName } : primaryModel,
          `opencode-server/${secondary}`,
        ],
        config: nested ? { ...config, nestedComboMode: "execute" } : config,
      });
      const response = await harness.handleChat(
        harness.buildRequest({
          body: {
            model: "opencode-deadline",
            messages: [{ role: "user", content: "Reply with a short fixture response" }],
            stream,
          },
        })
      );
      const text = await response.text();
      if (slow === "generation") {
        assert.deepEqual(posts, [primary], "no second generation after the outer deadline");
        assert.equal(response.status, 504, text);
        assert.match(text, /combo_target_timeout/);
      } else {
        assert.deepEqual(
          posts,
          [secondary],
          "fallback must still generate when the primary never sent"
        );
        assert.equal(response.status, 200, text);
        assert.match(text, /fallback answered/);
      }
    } finally {
      if (originalSafetyLatch === undefined) delete process.env.PROVIDER_SAFETY_STOPS_TERMINAL;
      else process.env.PROVIDER_SAFETY_STOPS_TERMINAL = originalSafetyLatch;
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
  });
}
