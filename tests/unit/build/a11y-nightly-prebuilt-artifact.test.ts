// Regression guard for the nightly a11y job (#16853).
//
// The job used to self-build the full dashboard through the Playwright webServer on the
// light pool (`omni-light`, jobs <= ~6 GB) and booted it on the runner's persistent
// $HOME. That build does not fit the pool (Turbopack ~40 GB RSS on the `.113`, #16169;
// webpack needs a >= 10 GB heap) and a stale $HOME/.omniroute database keeps the server
// from ever becoming healthy, so the 2026-10-18 run waited 30 silent minutes and failed
// with "Timed out waiting 1800000ms from config.webServer".
//
// Contract pinned here: `a11y-build` builds once on the build pool and uploads the
// artefact; `a11y` downloads and extracts it, boots it with OMNIROUTE_PLAYWRIGHT_SKIP_BUILD
// on a fresh DATA_DIR, never builds itself, and pipes the server output into the log.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const root = new URL("../../../", import.meta.url);
const playwrightConfig = fs.readFileSync(new URL("playwright.config.ts", root), "utf8");

test("playwright.config pipes the webServer stdout only when asked", () => {
  assert.match(
    playwrightConfig,
    /stdout:\s*process\.env\.OMNIROUTE_PLAYWRIGHT_WEB_SERVER_STDOUT === "pipe" \? "pipe" : "ignore"/
  );
});
