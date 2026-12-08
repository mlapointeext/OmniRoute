import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omni-cloud-auth-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = "cloud-auth-api-key-secret";
process.env.JWT_SECRET = "cloud-auth-jwt-secret";

const core = await import("../../src/lib/db/core.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const { createProviderConnection } = await import("../../src/models/index.ts");
const ORIGINAL_ENV_KEY = process.env.OMNIROUTE_API_KEY;
process.env.OMNIROUTE_API_KEY = "sk-deployment-env-key-1234567890";
const { POST } = await import("../../src/app/api/cloud/auth/route.ts");

const UPSTREAM_KEY = "sk-proj-SECRETSECRETSECRET1234567890abcd";
const PROJECT_ID = "acme-prod-project-4471";

await createProviderConnection({
  provider: "openai",
  authType: "apikey",
  name: "primary",
  apiKey: UPSTREAM_KEY,
  projectId: PROJECT_ID,
  isActive: true,
});
await createProviderConnection({
  provider: "anthropic",
  authType: "apikey",
  name: "secondary",
  apiKey: "sk-ant-OTHERSECRETOTHERSECRET9999",
  isActive: true,
});

const plainKey = await apiKeysDb.createApiKey("inference-only", "machine1234567890");
const manageKey = await apiKeysDb.createApiKey("manage", "machine1234567890", ["manage"]);
test.after(() => {
  if (ORIGINAL_ENV_KEY === undefined) delete process.env.OMNIROUTE_API_KEY;
  else process.env.OMNIROUTE_API_KEY = ORIGINAL_ENV_KEY;
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function authRequest(apiKey?: string) {
  return new Request("http://omniroute.example/api/cloud/auth", {
    method: "POST",
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
  });
}

test("the retired cloud-auth route returns no metadata to any caller", async () => {
  for (const key of [undefined, "unknown", plainKey.key, manageKey.key, process.env.OMNIROUTE_API_KEY]) {
    // Exercise the old route contract using all previous credentials against the same handler.
    const handler: (request: Request) => Response = POST;
    const result = handler(authRequest(key));
    assert.equal(result.status, 410);
    assert.deepEqual(await result.json(), { error: "Managed Cloud Sync has been retired." });
  }
});
