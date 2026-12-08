import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";

const root = new URL("../../../", import.meta.url);
const overviewPath = "./deploy/dockerhub/README.md";
const overviewFile = new URL(overviewPath, root);

test("Docker Hub overview is nonempty and fits the 25,000-byte limit", () => {
  const overview = readFileSync(overviewFile, "utf8");

  assert.ok(overview.trim(), "Docker Hub overview must have content");
  assert.ok(
    Buffer.byteLength(overview, "utf8") <= 25_000,
    "Docker Hub overview exceeds 25,000 bytes"
  );
});

test("Docker run and pull examples use the organization image", () => {
  const overview = readFileSync(overviewFile, "utf8");
  const commands = overview.replace(/\\\r?\n/g, " ").match(/^\s*docker (?:run|pull)\b[^\r\n]*/gm);

  assert.ok(commands, "Docker Hub overview must show how to run the image");
  for (const command of commands) {
    const imageReferences = command.matchAll(/\s([\w.-]+(?::\d+)?(?:\/[\w.-]+)+)(?=[:@\s]|$)/g);
    const repositories = Array.from(imageReferences, ([, repository]) => repository);
    assert.deepEqual(repositories, ["cheaperinference/omniroute"], command.trim());
  }
});

test("GitHub file links in the Docker Hub overview point to existing files", () => {
  const overview = readFileSync(overviewFile, "utf8");
  const links = Array.from(
    overview.matchAll(
      /https:\/\/github\.com\/cheaper-inference\/OmniRoute\/blob\/[^/\s]+\/([^\s)#?]+)/g
    )
  );

  assert.ok(links.length > 0, "Docker Hub overview must link to repository files");
  for (const [link, file] of links) {
    assert.ok(statSync(new URL(file, root), { throwIfNoEntry: false })?.isFile(), link);
  }
});
