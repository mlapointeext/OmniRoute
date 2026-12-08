import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
test("the shared installer pins release asset identity and validates before publishing PATH", () => {
  const source = readFileSync(
    new URL("../../scripts/ci/install-workflow-scanners.sh", import.meta.url),
    "utf8"
  );
  assert.match(source, /gh release download v1\.7\.12 --repo rhysd\/actionlint/);
  assert.match(source, /--pattern actionlint_1\.7\.12_linux_amd64\.tar\.gz/);
  assert.match(source, /8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8/);
  assert.match(source, /aa1facd105f0d83fe5c55b1adcd9d7417de5d83aa27471f91dc0b66cf3803577/);
  assert.ok(source.indexOf("sha256sum --check --strict") < source.indexOf("tar -xzf"));
  assert.ok(
    source.indexOf("Workflow scanner version mismatch") < source.indexOf('>> "$GITHUB_PATH"')
  );
});
