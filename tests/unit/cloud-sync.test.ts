import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("retired Cloud Sync preserves local settings and rejects authenticated mutations", async (t) => {
  const data = await mkdtemp(join(tmpdir(), "omniroute-retired-sync-"));
  process.env.DATA_DIR = data;
  process.env.CLOUD_URL = "https://old-destination.example.test";
  const { resetDbInstance } = await import("../../src/lib/db/core.ts");
  const { updateSettings, getSettings, isCloudEnabled } = await import("../../src/lib/db/settings.ts");
  const { GET, POST } = await import("../../src/app/api/sync/cloud/route.ts");
  t.after(async () => {
    resetDbInstance();
    await rm(data, { force: true, recursive: true });
  });
  assert.equal(await isCloudEnabled(), false);
  await updateSettings({ setupComplete: true, requireLogin: true, password: "fixture", cloudEnabled: true });

  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  const request = () => new Request("http://localhost/api/sync/cloud", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "enable", acknowledgeCredentialUpload: true }),
  });

  assert.equal((await POST(request())).status, 401);
  await updateSettings({ requireLogin: false });
  assert.equal((await POST(request())).status, 410);
  assert.deepEqual(await GET().json(), { enabled: false, connected: false });
  assert.equal((await getSettings()).cloudEnabled, true);
  assert.equal(await isCloudEnabled(), false);
  assert.equal(fetch.mock.callCount(), 0);
});
