// #10947 — GitHub rewrites spaces in uploaded asset names to dots. Keep the
// Windows installer filename explicit so users can find the documented release asset.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const electronManifest = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "electron", "package.json"), "utf8")
) as { build: Record<string, { artifactName?: string; productName?: string } | undefined> };
const buildConfig = electronManifest.build;

/** Expand an electron-builder artifact-name template the way the packager does. */
function expandArtifactName(template: string, version: string, ext: string): string {
  return template
    .replace(/\$\{productName\}/g, String(buildConfig.productName ?? ""))
    .replace(/\$\{version\}/g, version)
    .replace(/\$\{ext\}/g, ext);
}

test("#10947 the NSIS installer name is set explicitly and carries no space", () => {
  const artifactName = buildConfig.nsis?.artifactName;
  assert.ok(
    artifactName,
    "nsis.artifactName must be set: the electron-builder default is " +
      "`${productName} Setup ${version}.${ext}`, whose spaces GitHub rewrites to dots on upload"
  );
  assert.ok(
    !/\s/.test(artifactName),
    `nsis.artifactName must not contain whitespace, got ${JSON.stringify(artifactName)}`
  );
});

test("#10947 the NSIS name still contains 'Setup'", () => {
  // The release workflow picks the portable exe by skipping the installer with
  // `case "$file" in *Setup*) continue ;;`, so renaming it away from "Setup"
  // would silently publish the installer as OmniRoute.exe.
  assert.match(String(buildConfig.nsis?.artifactName), /Setup/);
});

test("#10947 the built installer name matches the documented release asset", () => {
  const guide = fs.readFileSync(path.join(repoRoot, "docs/guides/ELECTRON_GUIDE.md"), "utf8");
  const built = expandArtifactName(String(buildConfig.nsis?.artifactName), "X.Y.Z", "exe");
  assert.equal(built, "OmniRoute.Setup.X.Y.Z.exe");
  assert.ok(guide.includes(`\`${built}\``), "desktop guide must list the Windows installer filename");
});

test("#10947 no configured artifact name anywhere contains whitespace", () => {
  for (const [target, config] of Object.entries(buildConfig)) {
    const artifactName = config?.artifactName;
    if (typeof artifactName !== "string") continue;
    assert.ok(
      !/\s/.test(artifactName),
      `${target}.artifactName must not contain whitespace, got ${JSON.stringify(artifactName)}`
    );
  }
});
