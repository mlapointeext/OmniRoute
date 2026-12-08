import assert from "node:assert/strict";
import test from "node:test";

import { isCompleteMultiArchManifest } from "../../../scripts/ci/docker-image-complete.mjs";

test("the multi-arch validator ignores both attestation manifests and rejects duplicate amd64", () => {
  const amd64 = { platform: { os: "linux", architecture: "amd64" } };
  const arm64 = { platform: { os: "linux", architecture: "arm64" } };
  const attestation = { platform: { os: "unknown", architecture: "unknown" } };

  assert.equal(
    isCompleteMultiArchManifest({ manifests: [amd64, attestation, arm64, attestation] }),
    true
  );
  assert.equal(
    isCompleteMultiArchManifest({ manifests: [amd64, attestation, amd64, attestation] }),
    false
  );
});
