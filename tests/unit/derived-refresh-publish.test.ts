import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PUBLISH_SCRIPT = "scripts/release/derived-refresh-publish.sh";
const PUBLISH_PATH = path.join(ROOT, PUBLISH_SCRIPT);
const publishScript = fs.readFileSync(PUBLISH_PATH, "utf8");
const REFRESH_BRANCH = "chore/derived-refresh";
const PROTECTED_BRANCH = "chore/derived-refresh-protected";
const BOT_NAME = "github-actions[bot]";
const BOT_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com";
function sh(cwd: string, cmd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...env },
  });
  assert.equal(res.status, 0, `${cmd} ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

/** Writes an executable fake `gh` into `bin` that runs `body` (bash) and logs its argv. */
function fakeGh(bin: string, body: string) {
  fs.mkdirSync(bin, { recursive: true });
  const gh = path.join(bin, "gh");
  fs.writeFileSync(
    gh,
    `#!/usr/bin/env bash\nargs="$*"\nprintf "%s\\n" "\${args//$'\\n'/ }" >> "$GH_LOG"\n${body}\n`
  );
  fs.chmodSync(gh, 0o755);
}

function runBash(args: string[], cwd: string, dir: string, env: Record<string, string>) {
  const files = {
    GITHUB_OUTPUT: path.join(dir, "output"),
    GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
    GH_LOG: path.join(dir, "gh.log"),
  };
  for (const f of Object.values(files)) fs.writeFileSync(f, "");
  const res = spawnSync("bash", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GITHUB_REPOSITORY: "cheaper-inference/OmniRoute",
      RUNNER_TEMP: dir,
      ...files,
      ...env,
    },
  });
  const read = (f: string) => fs.readFileSync(f, "utf8");
  return {
    status: res.status,
    stderr: res.stderr,
    output: read(files.GITHUB_OUTPUT),
    summary: read(files.GITHUB_STEP_SUMMARY),
    gh: read(files.GH_LOG),
  };
}
const BASE = "release/v1.0.0";
const SKILL = "skills/x/SKILL.md";
const MAINTAINER_EMAIL = "maintainer@example.com";

function initPublishRepo(dir: string) {
  const origin = path.join(dir, "origin.git");
  const work = path.join(dir, "work");
  const git = (...args: string[]) => sh(work, "git", args);
  const remote = (...args: string[]) => sh(dir, "git", ["--git-dir", origin, ...args]);
  sh(dir, "git", ["init", "-q", "--bare", origin]);
  sh(dir, "git", ["init", "-q", "-b", BASE, work]);
  git("remote", "add", "origin", origin);
  git("config", "user.name", "Maintainer");
  git("config", "user.email", MAINTAINER_EMAIL);
  fs.writeFileSync(path.join(work, "facts.md"), "providers: 1\n");
  fs.mkdirSync(path.dirname(path.join(work, SKILL)), { recursive: true });
  fs.writeFileSync(path.join(work, SKILL), "# Original skill\n");
  // The publisher uses relative script paths. Node resolves the real queue config from this link.
  fs.symlinkSync(path.join(ROOT, "scripts"), path.join(work, "scripts"), "dir");
  git("add", "-A");
  git("commit", "-q", "-m", "release");
  git("push", "-q", "origin", BASE);
  return { work, git, remote, baseSha: git("rev-parse", "HEAD") };
}

function mockPublishGh(dir: string) {
  fakeGh(
    path.join(dir, "bin"),
    [
      'case "$1 $2" in',
      '  "auth setup-git"|"pr edit"|"pr close") exit 0 ;;',
      '  "pr list")',
      '    if [ "${GH_FAIL_PR_LIST:-}" = true ] && printf "%s\\n" "$@" | grep -q mergeable; then',
      '      echo "PR queue metadata lookup failed" >&2; exit 17',
      "    fi",
      '    if [ "${@: -2:1}" = --jq ]; then',
      '      jq -r "${!#}" <<< "${GH_OPEN_PR:-[]}"',
      "    else",
      '      printf "%s" "${GH_OPEN_PR:-[]}"',
      "    fi ;;",
      '  "pr view")',
      '    case "${!#}" in',
      '      .headRefOid) printf "%s" "${GH_PR_HEAD:?}" ;;',
      '      .baseRefName) printf "%s" "${GH_PR_BASE:?}" ;;',
      "      *) exit 1 ;;",
      "    esac ;;",
      '  "pr create")',
      '    if [ -n "${GH_FAIL_HEAD:-}" ] && printf "%s\\n" "$@" | grep -Fxq "$GH_FAIL_HEAD"; then',
      '      echo "PR creation failed" >&2; exit 17',
      "    fi",
      '    echo "https://example.invalid/pull/new" ;;',
      '  *) printf "Unexpected gh call: %s\\n" "$*" >&2; exit 1 ;;',
      "esac",
    ].join("\n")
  );
}

const publishEnv = {
  GH_TOKEN: "x",
  HAS_PR_TOKEN: "true",
  BASE,
  BASE_RED_ISSUE: "",
  RUN_URL: "https://example.invalid/run/1",
  BOT_NAME,
  BOT_EMAIL,
};

const NOW_EPOCH = 1_800_000_000;
const QUEUE_MAX_AGE_SECONDS = 72 * 60 * 60;
const requiresNullDelimitedMapfile = {
  skip:
    spawnSync("bash", ["-c", "mapfile -d '' -t files </dev/null"]).status === 0
      ? false
      : "requires Bash with mapfile -d support",
};

function runPublish({
  tip,
  diff,
  branch = REFRESH_BRANCH,
  advanceBase = false,
  label,
  mergeable = "MERGEABLE",
  prBase = "release/v0.9.0",
  prHeadMatches = true,
  tipAgeSeconds = 3600,
  failPrList = false,
}: {
  tip: "bot" | "amended";
  diff: boolean | "same";
  branch?: string;
  advanceBase?: boolean;
  label?: string;
  mergeable?: "MERGEABLE" | "UNKNOWN" | "CONFLICTING";
  prBase?: string;
  prHeadMatches?: boolean;
  tipAgeSeconds?: number;
  failPrList?: boolean;
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "derived-refresh-publish-"));
  try {
    const { work, git, remote } = initPublishRepo(dir);
    const facts = path.join(work, "facts.md");
    git("switch", "-q", "-c", branch);
    fs.writeFileSync(facts, "providers: 2\n");
    git("add", "facts.md");
    sh(
      work,
      "git",
      [
        "-c",
        `user.name=${BOT_NAME}`,
        "-c",
        `user.email=${BOT_EMAIL}`,
        "commit",
        "-q",
        "-m",
        "chore(docs): refresh derived numbers",
      ],
      {
        GIT_AUTHOR_DATE: `@${NOW_EPOCH - 2 * QUEUE_MAX_AGE_SECONDS} +0000`,
        GIT_COMMITTER_DATE: `@${NOW_EPOCH - tipAgeSeconds} +0000`,
      }
    );
    if (tip === "amended") {
      fs.writeFileSync(facts, "providers: 2 (hand fix)\n");
      git("add", "facts.md");
      git("commit", "-q", "--amend", "--no-edit");
      assert.equal(git("log", "-1", "--format=%ae %ce"), `${BOT_EMAIL} ${MAINTAINER_EMAIL}`);
    }
    git("push", "-q", "origin", branch);
    const before = remote("rev-parse", branch);

    git("switch", "-q", BASE);
    if (advanceBase) git("commit", "-q", "--allow-empty", "-m", "Advance release");
    const baseSha = git("rev-parse", "HEAD");
    if (diff) fs.writeFileSync(facts, diff === "same" ? "providers: 2\n" : "providers: 3\n");
    git("add", "-A");
    const body = path.join(dir, "body.md");
    const files = path.join(dir, "files");
    fs.writeFileSync(body, "Nightly refresh\n");
    fs.writeFileSync(files, diff ? "facts.md\0" : "");

    mockPublishGh(dir);
    const result = runBash(
      [PUBLISH_PATH, branch, "chore(docs): refresh derived numbers", body, files],
      work,
      dir,
      {
        ...publishEnv,
        BASE_SHA: baseSha,
        REFRESH_TREE: git("write-tree"),
        GH_OPEN_PR: JSON.stringify([
          {
            number: 7,
            baseRefName: prBase,
            isCrossRepository: false,
            headRefOid: prHeadMatches ? before : baseSha,
            labels: [
              { name: "docs" },
              ...(label ? [{ name: label }] : []),
              { name: "omni-queue-hotfix" },
            ],
            mergeable,
          },
        ]),
        GH_PR_HEAD: before,
        GH_PR_BASE: BASE,
        GH_FAIL_PR_LIST: String(failPrList),
        DERIVED_REFRESH_NOW_EPOCH: String(NOW_EPOCH),
      }
    );
    const after = remote("rev-parse", branch);
    return {
      ...result,
      pushed: before !== after,
      parent: remote("rev-parse", `${after}^`),
      baseSha,
      localHead: git("rev-parse", "HEAD"),
      localBranch: git("rev-parse", "--abbrev-ref", "HEAD"),
      renderedBody: fs.existsSync(`${body}.rendered`),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test(
  "derived refresh publisher: the protected PR keeps its SHA when its parent and tree are identical",
  requiresNullDelimitedMapfile,
  () => {
    const result = runPublish({ tip: "bot", diff: "same", branch: PROTECTED_BRANCH });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.pushed, false);
    assert.match(result.summary, /same parent and tree.*Skipped commit and push/);
    assert.match(result.gh, /^pr edit 7 /m, "a retry still reconciles PR metadata");
  }
);

test(
  "derived refresh publisher: an identical tree with a different parent publishes a new SHA",
  requiresNullDelimitedMapfile,
  () => {
    const result = runPublish({
      tip: "bot",
      diff: "same",
      branch: PROTECTED_BRANCH,
      advanceBase: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.pushed, true);
    assert.equal(result.parent, result.baseSha);
  }
);

test(
  "derived refresh publisher: a hand fix amended onto the bot commit is never overwritten",
  requiresNullDelimitedMapfile,
  () => {
    const amended = runPublish({ tip: "amended", diff: true });
    assert.equal(amended.status, 0, amended.stderr);
    assert.equal(amended.pushed, false, "the amended tip keeps its hand fix");
    assert.match(
      amended.summary,
      /has a tip pushed by hand\. Left the branch and any open PR as is\./
    );
    assert.doesNotMatch(amended.gh, /^pr (edit|create|close)/m);

    const robot = runPublish({ tip: "bot", diff: true });
    assert.equal(robot.status, 0, robot.stderr);
    assert.equal(robot.pushed, true, "the robot's own tip is rebuilt");
    assert.match(robot.gh, /^pr edit 7 .* --base release\/v1\.0\.0 /m);
    assert.match(robot.gh, /^pr view 7 .* --json baseRefName --jq \.baseRefName$/m);
    assert.doesNotMatch(robot.gh, /^pr (create|close)/m);
    assert.match(robot.summary, /Updated #7 from `chore\/derived-refresh`\./);
  }
);

test("derived refresh publisher: a stale refresh PR whose bot commit was amended by hand is not closed", () => {
  const amended = runPublish({ tip: "amended", diff: false });
  assert.equal(amended.status, 0, amended.stderr);
  assert.equal(amended.pushed, false);
  assert.doesNotMatch(amended.gh, /^pr close/m);
  assert.match(
    amended.summary,
    /has a tip pushed by hand\. Left the branch and any open PR as is\./
  );

  const robot = runPublish({ tip: "bot", diff: false });
  assert.equal(robot.status, 0, robot.stderr);
  assert.equal(robot.pushed, false, "closing a PR preserves its remote branch");
  assert.match(robot.gh, /^pr view 7 .* --json headRefOid --jq \.headRefOid\npr close 7 /m);
  assert.doesNotMatch(robot.gh, /--delete-branch/);
  assert.match(robot.summary, /Closed the stale refresh PR #7\./);
});

const queuedPublish = {
  tip: "bot",
  diff: "same",
  advanceBase: true,
  label: "omni-queue",
  prBase: BASE,
} as const;

function assertPublishUntouched(result: ReturnType<typeof runPublish>) {
  assert.equal(result.pushed, false, "the remote tip keeps its SHA");
  assert.equal(result.localHead, result.baseSha, "no local commit");
  assert.equal(result.localBranch, BASE, "no checkout or reset");
  assert.equal(result.renderedBody, false);
  assert.doesNotMatch(result.gh, /^pr (edit|create|close)\b/m);
}

for (const { name, options } of [
  { name: "MERGEABLE and one hour old", options: {} },
  {
    name: "UNKNOWN on the protected branch",
    options: { mergeable: "UNKNOWN", branch: PROTECTED_BRANCH },
  },
  { name: "exactly 72 hours old", options: { tipAgeSeconds: QUEUE_MAX_AGE_SECONDS } },
  { name: "labeled Omni-Queue", options: { label: "Omni-Queue" } },
] as const) {
  test(`derived refresh publisher: leaves a queued PR untouched when ${name}`, () => {
    const result = runPublish({ ...queuedPublish, ...options });
    assert.equal(result.status, 0, result.stderr);
    assertPublishUntouched(result);
    assert.equal(result.gh.trim().split("\n").length, 1, "only the existing PR list call");
    const branch = "branch" in options ? options.branch : REFRESH_BRANCH;
    assert.ok(
      result.summary.includes(
        `PR #7 from \`${branch}\` is in the merge queue. Left its head as is`
      ),
      result.summary
    );
  });
}

for (const { name, options } of [
  { name: "the queue label is missing", options: { label: undefined } },
  { name: "GitHub reports CONFLICTING", options: { mergeable: "CONFLICTING" } },
  { name: "the PR targets a different base", options: { prBase: "release/v0.9.0" } },
  { name: "the PR head differs from the remote tip", options: { prHeadMatches: false } },
  {
    name: "the tip is 72 hours and one second old",
    options: { tipAgeSeconds: QUEUE_MAX_AGE_SECONDS + 1 },
  },
] as const) {
  test(
    `derived refresh publisher: rebuilds and edits the PR when ${name}`,
    requiresNullDelimitedMapfile,
    () => {
      const result = runPublish({ ...queuedPublish, ...options });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.pushed, true);
      assert.equal(result.parent, result.baseSha);
      assert.ok(result.gh.includes(`pr edit 7 --repo cheaper-inference/OmniRoute --base ${BASE} `));
      if ("prBase" in options) {
        assert.ok(
          result.gh.includes(
            "pr view 7 --repo cheaper-inference/OmniRoute --json baseRefName --jq .baseRefName\n"
          )
        );
      }
      assert.doesNotMatch(result.gh, /^pr (create|close)\b/m);
    }
  );
}

test("derived refresh publisher: a queued PR with a hand-pushed tip keeps the hand-pushed summary", () => {
  const result = runPublish({ ...queuedPublish, tip: "amended" });
  assert.equal(result.status, 0, result.stderr);
  assertPublishUntouched(result);
  assert.match(
    result.summary,
    /has a tip pushed by hand\. Left the branch and any open PR as is\./
  );
});

test("derived refresh publisher: closes a queued PR when there are no refreshed files", () => {
  const result = runPublish({ ...queuedPublish, diff: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.pushed, false);
  assert.ok(
    result.gh.includes(
      "pr view 7 --repo cheaper-inference/OmniRoute --json headRefOid --jq .headRefOid\npr close 7 "
    )
  );
  assert.doesNotMatch(result.gh, /^pr (edit|create)\b/m);
  assert.ok(
    result.summary.includes(
      `No refreshed files for \`${REFRESH_BRANCH}\` on \`${BASE}\`.\nClosed the stale refresh PR #7.`
    )
  );
});

test("derived refresh publisher: a failed queue metadata lookup stops publication without a push", () => {
  const result = runPublish({ ...queuedPublish, failPrList: true });
  assert.equal(result.status, 17, result.stderr);
  assert.match(result.stderr, /PR queue metadata lookup failed/);
  assertPublishUntouched(result);
});

test("derived refresh publisher: the publisher queue label matches the merge queue config", () => {
  const config = JSON.parse(
    fs.readFileSync(path.join(ROOT, "config/merge-queue/config.json"), "utf8")
  ) as { label: string };
  const queueLabel = publishScript.match(/^QUEUE_LABEL="([^"\n]+)"$/m)?.[1];
  assert.ok(queueLabel, "the publisher declares a queue label");
  assert.equal(queueLabel, config.label);
});
