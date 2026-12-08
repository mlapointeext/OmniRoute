import test from "node:test";
import assert from "node:assert/strict";
import { GET } from "../../src/app/api/docs/route.ts";

for (const basePath of ["", "/router"]) {
  test(`GET /api/docs redirects to the local explorer under "${basePath || "/"}"`, async (t) => {
    const key = "NEXT_PUBLIC_OMNIROUTE_BASE_PATH";
    const fallbackKey = "OMNIROUTE_BASE_PATH";
    const previous = process.env[key];
    const previousFallback = process.env[fallbackKey];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
      if (previousFallback === undefined) delete process.env[fallbackKey];
      else process.env[fallbackKey] = previousFallback;
    });
    process.env[key] = basePath;
    delete process.env[fallbackKey];

    const response = GET();
    assert.equal(response.status, 307);
    assert.equal(response.headers.get("location"), `${basePath}/docs/api-explorer`);
    assert.equal(await response.text(), "");
  });
}
