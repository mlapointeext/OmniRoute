import { printInfo, printError, printWarning, printSuccess } from "../io.mjs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { npmBin, npmExecInvocation } from "../npm-exec.mjs";
import { readPidFile, isPidRunning } from "../utils/pid.mjs";
import { resolveDataDir } from "../data-dir.mjs";
import {
  createDefaultPreflightContext,
  isExactVersion,
  launchManagedUpdateCoordinator,
  preflightManagedUpdate,
  waitForManagedUpdateOutcome,
} from "../updateTransaction.mjs";

const execFileAsync = promisify(execFile);

// This file lives at <pkgRoot>/bin/cli/commands/update.mjs — resolve package
// paths relative to the script, NOT process.cwd(). On a global npm/brew install
// the user's cwd is not the package root, so cwd-relative lookups break (#3295).
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(SCRIPT_DIR, "..", "..", "..");
const BIN_DIR = path.join(PKG_ROOT, "bin");

export async function getCurrentVersion() {
  try {
    const { readFileSync } = await import("node:fs");
    const pkg = JSON.parse(readFileSync(path.join(PKG_ROOT, "package.json"), "utf-8"));
    return pkg.version;
  } catch {
    return null;
  }
}

// `--prefer-online` forces npm to revalidate its HTTP cache against the registry.
// Without it `npm view` can return a stale cached version (e.g. report 3.8.30 as
// "latest" after 3.8.31 was published), so the updater told users on an old build
// they were already on the latest version (#4376). `execFn` and `platform` are
// injectable for tests.
export async function getLatestVersion(execFn = execFileAsync, platform = process.platform) {
  try {
    // Every token is a literal, so joining them into a command line on win32 cannot
    // splice a runtime value into it (Hard Rule #13) — npmExecInvocation enforces
    // that. It also hands execFile an EMPTY args array there, so the shell is
    // enabled for npm.cmd without tripping DEP0190 (#15327).
    const { stdout } = await execFn(
      ...npmExecInvocation(
        platform,
        npmBin(platform),
        ["view", "omniroute", "version", "--prefer-online"],
        { timeoutMs: 15000 }
      )
    );
    return stdout.trim();
  } catch {
    return null;
  }
}

export async function createBackup() {
  const binPath = BIN_DIR;
  const backupDir = path.join(homedir(), ".omniroute", "backups", `omniroute-${Date.now()}`);

  try {
    const { mkdirSync, cpSync, existsSync } = await import("node:fs");
    if (!existsSync(binPath)) return null;

    mkdirSync(backupDir, { recursive: true });
    const files = ["omniroute.mjs", "cli", "nodeRuntimeSupport.mjs", "mcp-server.mjs"];
    for (const f of files) {
      const src = path.join(binPath, f);
      if (existsSync(src)) {
        // cpSync handles both files and directories; the old copyFileSync threw
        // EISDIR on the "cli" directory, which was swallowed by the catch (#3295).
        cpSync(src, path.join(backupDir, f), { recursive: true });
      }
    }
    return backupDir;
  } catch {
    return null;
  }
}

// #11885: `--apply` installs the new files (npm install -g) and re-reads
// package.json from disk to confirm it, but a long-lived server process keeps
// serving whatever it loaded at its last start — Node caches a `require()`d
// package.json per resolved path for the life of the process. A later
// `omniroute update` then correctly reports "already up to date" (the files
// ARE current) while the running server is still stale, matching the reported
// symptom. `--apply` never restarted anything and its success message ("Run
// `omniroute --version` to verify.") implied the update was already live.
//
// `restart.mjs`'s `runRestartCommand()` stops then re-spawns the server detached
// (via `serve.mjs::runServe` with `daemon: true`, #17168), which is still a
// materially bigger behavior change than this fix warrants to invoke
// unconditionally and unattended from `--apply`. Instead, detect whether a
// CLI-managed server is currently running (the same PID file `stop.mjs`/
// `restart.mjs` already trust) and print an explicit, prominent instruction —
// honest about what did and didn't happen — rather than silently assuming.
export async function isServerProcessRunning(deps = { readPidFile, isPidRunning }) {
  const pid = deps.readPidFile("server");
  return Boolean(pid && deps.isPidRunning(pid));
}

export async function printPostApplyGuidance(latest, deps = { readPidFile, isPidRunning }) {
  const running = await isServerProcessRunning(deps);
  if (running) {
    printWarning(`Files updated to ${latest}, but the running server is still on the old version.`);
    printInfo("  Run `omniroute restart` now to apply this update.");
  } else {
    printInfo(`No running OmniRoute server was detected via the CLI's PID file.`);
    printInfo(
      `  Start it with \`omniroute serve\` (or restart your existing process) to run ${latest}.`
    );
  }
  printInfo(
    "`omniroute --version` will keep reporting the old version until the process restarts."
  );
}

// Human wording for the pre-flight reasons that leave an environment on today's flow.
const MANAGED_UNSUPPORTED_REASONS = {
  "unsupported-platform": "automatic rollback is only available on Linux",
  container: "this is a container, update it from the host",
  electron: "the desktop app updates itself",
  "not-global-install": "OmniRoute is not a global npm install",
  "version-mismatch": "the installed package does not match the running version",
  "no-managed-service": "no CLI-managed service (`omniroute serve --daemon`) is running",
  "supervisor-managed": "the service runs under the foreground supervisor",
  "other-supervisor": "the service is managed by another supervisor (systemd, pm2)",
  "environment-unreadable": "the service environment cannot be read",
  "data-dir-mismatch": "the service uses a different data directory than this command",
  "tls-not-supported": "the service terminates TLS itself",
  "host-not-loopback-reachable": "the service is not reachable on the loopback address",
  "port-unknown": "the service port could not be determined",
};

const MANAGED_REFUSED_REASONS = {
  "update-in-progress": "another managed update is already running",
  "external-data-symlink":
    "a symbolic link in the data directory points outside the data directory, so a snapshot could not capture or restore what it points to",
  "npm-prefix-mismatch":
    "npm would install into a different global location for the service's environment than the one this package lives in",
  "insufficient-disk-space":
    "there is not enough free disk space for the data snapshot and the package copy",
};

function describeManagedReason(table, reason) {
  return table[reason] ?? reason;
}

/**
 * `--rollback-on-failure`: hand the update to the detached coordinator and follow it.
 * `handled: false` means the environment is outside the supported cut and the caller
 * continues with the usual update flow. Dependencies are injectable for tests.
 */
export async function runManagedUpdateFromCli({ current, latest, deps = {} }) {
  if (!isExactVersion(latest) || !isExactVersion(current)) {
    printError("Cannot run a managed update: the version is not an exact release number.");
    return { handled: true, exitCode: 1 };
  }
  const { randomUUID } = await import("node:crypto");
  const plan = {
    operationId: randomUUID(),
    previousVersion: current,
    targetVersion: latest,
    readinessTimeoutMs: 180_000,
  };
  const dataDir = resolveDataDir();
  const preflight =
    deps.preflight ??
    (() =>
      preflightManagedUpdate(
        createDefaultPreflightContext({ dataDir, packageRoot: PKG_ROOT }),
        plan
      ));
  const launch = deps.launch ?? ((input) => launchManagedUpdateCoordinator(input));
  const wait =
    deps.wait ??
    ((operationId, options) => waitForManagedUpdateOutcome(dataDir, operationId, options));

  const pre = await preflight(plan);
  if (pre.kind === "unsupported") {
    printWarning(
      `--rollback-on-failure is not available here (${describeManagedReason(MANAGED_UNSUPPORTED_REASONS, pre.reason)}). Continuing with the standard update, without automatic rollback.`
    );
    return { handled: false };
  }
  if (pre.kind === "refused") {
    printError(
      `Update not started: ${describeManagedReason(MANAGED_REFUSED_REASONS, pre.reason)}. Nothing was changed.`
    );
    return { handled: true, exitCode: 1 };
  }

  printInfo(
    `Updating to ${latest} with automatic recovery. The service stops during the swap and a snapshot of your data is taken first.`
  );
  try {
    await launch({ plan, runtime: pre.runtime, environment: pre.environment });
  } catch {
    printError("Could not start the update coordinator. Nothing was changed.");
    return { handled: true, exitCode: 1 };
  }

  let shownPhase = null;
  const state = await wait(plan.operationId, {
    onPhase: (next) => {
      if (next.phase !== shownPhase) {
        shownPhase = next.phase;
        printInfo(`  phase: ${next.phase}`);
      }
    },
  });
  return reportManagedOutcome(state, {
    previous: current,
    target: latest,
    stateFile: `${dataDir}/managed-update/${plan.operationId}/state.json`,
    logFile: `${dataDir}/managed-update/${plan.operationId}/coordinator.log`,
  });
}

function reportManagedOutcome(state, { previous, target, stateFile, logFile }) {
  switch (state?.status) {
    case "updated":
      printSuccess(
        `Updated to ${state.runningVersion ?? target}. The service restarted on the new version and answered its readiness check.`
      );
      return { handled: true, exitCode: 0 };
    case "rolled-back":
      printError(
        `The update to ${target} failed${state.reason ? ` (${state.reason})` : ""}. Rolled back: version ${state.runningVersion ?? previous} and its data are restored and running again.`
      );
      return { handled: true, exitCode: 1 };
    case "manual-recovery":
      printError(
        `The update to ${target} failed and automatic recovery did not complete${state.reason ? ` (${state.reason})` : ""}: manual recovery is required.`
      );
      for (const step of state.recovery?.steps ?? []) printInfo(`  - ${step}`);
      if (state.snapshotPath) printInfo(`  Data snapshot preserved at: ${state.snapshotPath}`);
      return { handled: true, exitCode: 1 };
    case "unsupported":
      printError(
        `Update not applied: ${describeManagedReason({ ...MANAGED_UNSUPPORTED_REASONS, ...MANAGED_REFUSED_REASONS }, state.reason)}. Nothing was changed.`
      );
      return { handled: true, exitCode: 1 };
    default:
      printWarning(
        `Still waiting for the update to finish. It keeps running in the background; read its state in ${stateFile}, and its log in ${logFile} (a verdict that could not be written to the state file is logged there), before starting another update.`
      );
      return { handled: true, exitCode: 1 };
  }
}

export function registerUpdate(program) {
  const command = program.command("update").description("Show instructions for installing a local upgrade");
  for (const flag of ["--check", "--apply", "--changelog", "--dry-run", "--no-backup", "--yes", "--rollback-on-failure"]) {
    command.addOption(command.createOption(flag).hideHelp());
  }
  command.action(async () => {
    const exitCode = await runUpdateCommand();
    if (exitCode !== 0) process.exit(exitCode);
  });
}

export async function runUpdateCommand() {
  printError("Install an operator-supplied local artifact to upgrade OmniRoute.");
  return 1;
}
