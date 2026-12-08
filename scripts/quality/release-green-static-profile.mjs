import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load as parseYaml } from "js-yaml";
import { execFileSync } from "node:child_process";

const LOOP_ARRAY_OPEN = /^(?:gates|new_code_gates)=\($/;

/**
 * The gate-name arrays (`gates=(` / `new_code_gates=(` … `)`, one name or more per line, `#`
 * comments allowed) of a quality.yml gate-loop script, one array of names each. Line-based on
 * purpose: no regex spans lines.
 */
export function loopGateArrays(script) {
  const arrays = [];
  let current = null;
  for (const raw of String(script ?? "").split("\n")) {
    const line = raw.split("#")[0].trim();
    if (current === null) {
      if (LOOP_ARRAY_OPEN.test(line)) current = [];
    } else if (line === ")") {
      arrays.push(current);
      current = null;
    } else if (line) {
      current.push(...line.split(" ").filter(Boolean));
    }
  }
  return arrays;
}

/** Validate a versioned argv inventory; workflow shell is inspected, never executed or expanded. */
export function validateFullCiProfile(profile, scripts, ci, quality) {
  if (
    profile?.schemaVersion !== 1 ||
    !Array.isArray(profile.gates) ||
    !profile.gates.length ||
    !Array.isArray(profile.sourceJobs) ||
    !Array.isArray(profile.exclusions)
  ) {
    throw new Error("Invalid full static profile");
  }
  const ids = new Set();
  const aliases = new Set();
  for (const gate of profile.gates) {
    if (
      !gate?.id ||
      ids.has(gate.id) ||
      !["hard", "drift"].includes(gate.kind) ||
      !Array.isArray(gate.args) ||
      gate.args.length < 2 ||
      gate.args[0] !== "run" ||
      gate.args.some((arg) => typeof arg !== "string" || /[\$`\n\r]/.test(arg)) ||
      !scripts[gate.args[1]] ||
      scripts[gate.args[1]] !== gate.command ||
      gate.args.some((arg) => /^(?:--update|--fix|--write)(?:=|$)/.test(arg)) ||
      (gate.env &&
        Object.values(gate.env).some(
          (value) => typeof value !== "string" || /[\$`\n\r]/.test(value)
        ))
    ) {
      throw new Error(`Invalid or stale full static gate: ${gate?.id}`);
    }
    ids.add(gate.id);
    aliases.add(gate.args[1]);
  }
  const excluded = new Set();
  for (const exclusion of profile.exclusions) {
    if (!exclusion.alias || !exclusion.reason || aliases.has(exclusion.alias)) {
      throw new Error("Invalid full static exclusion");
    }
    excluded.add(exclusion.alias);
  }
  // This is a coverage alarm only. The executable arguments come exclusively from
  // the reviewed manifest. A newly added direct npm gate must be modeled explicitly.
  if (ci !== undefined) {
    const workflow = parseYaml(ci);
    for (const job of profile.sourceJobs) {
      if (!Array.isArray(workflow?.jobs?.[job]?.steps))
        throw new Error(`Missing source job: ${job}`);
      for (const step of workflow.jobs[job].steps) {
        for (const match of String(step.run || "").matchAll(/\bnpm run ([a-z][\w:-]*)/g)) {
          const alias = match[1];
          if (!aliases.has(alias) && !excluded.has(alias)) {
            throw new Error(`Unmodeled workflow command: ${job}/${alias}`);
          }
        }
      }
    }
  }
  if (quality !== undefined) {
    const qualityWorkflow = parseYaml(quality);
    let arrays = 0;
    for (const job of Object.values(qualityWorkflow?.jobs || {})) {
      for (const step of job.steps || []) {
        for (const names of loopGateArrays(step.run)) {
          arrays++;
          for (const name of names) {
            if (!aliases.has(`check:${name}`) && !excluded.has(`check:${name}`)) {
              throw new Error(`Unmodeled quality gate: check:${name}`);
            }
          }
        }
      }
    }
    if (arrays !== 2)
      throw new Error("Quality gate declarations changed; reconcile the static profile");
  }
  return profile.gates.map(({ id, job, args, env, kind }) => ({ id, job, args, env, kind }));
}

/** Resolve a locally available base. The static profile never fetches refs. */
export function resolveReleaseBaseSha(root, ref, localOnly = false) {
  const git = (args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      timeout: 30000,
    }).trim();
  const lookup = (args) => {
    try {
      return git(args);
    } catch (error) {
      if (error.status === 1) return undefined;
      throw error;
    }
  };
  const commit = (revision) =>
    lookup(["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`]);
  const hasMergeBase = (sha) => Boolean(lookup(["merge-base", sha, "HEAD"]));
  const relatedCommit = (revision) => {
    const sha = commit(revision);
    return sha && hasMergeBase(sha) ? sha : undefined;
  };
  const noMergeBase =
    "has no merge base with HEAD. Check whether the Git history is shallow or unrelated.";
  if (localOnly && process.env.GITHUB_BASE_SHA) {
    const sha = process.env.GITHUB_BASE_SHA;
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha) || !commit(sha))
      throw new Error("GITHUB_BASE_SHA must name a full commit SHA present in this checkout");
    if (!hasMergeBase(sha)) throw new Error(`GITHUB_BASE_SHA ${noMergeBase}`);
    return sha;
  }
  const configured = commit(`refs/remotes/origin/${ref}`);
  if (configured && hasMergeBase(configured)) return configured;
  if (localOnly) {
    const defaultBranch = relatedCommit("refs/remotes/origin/HEAD");
    if (defaultBranch) return defaultBranch;
    const relatedBranches = git(["for-each-ref", "--format=%(refname)", "refs/remotes/origin/"])
      .split("\n")
      .filter((name) => name && name !== "refs/remotes/origin/HEAD")
      .map(relatedCommit)
      .filter(Boolean);
    if (relatedBranches.length === 1) return relatedBranches[0];
    throw new Error(
      `No unambiguous local release base for origin/${ref}. Set GITHUB_BASE_SHA to a commit related to HEAD.`
    );
  }
  if (configured) throw new Error(`origin/${ref} ${noMergeBase}`);
  throw new Error(`Could not resolve origin/${ref}`);
}

/**
 * Pin a gate's GITHUB_BASE_REF to a fixed SHA. Keep workflow coverage checks whenever
 * their sources exist and use the local Git refs when those workflows have been retired.
 */
export function loadFullCiProfile(root, resolveBaseSha = resolveReleaseBaseSha) {
  const read = (path) => readFileSync(join(root, path), "utf8");
  const readWorkflow = (path) => {
    try {
      return read(path);
    } catch (error) {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }
  };
  const ci = readWorkflow(".github/workflows/ci.yml");
  const quality = readWorkflow(".github/workflows/quality.yml");
  const gates = validateFullCiProfile(
    JSON.parse(read("config/quality/release-green-static-profile.json")),
    JSON.parse(read("package.json")).scripts,
    ci,
    quality
  );
  for (const gate of gates) {
    if (gate.env?.GITHUB_BASE_REF) {
      gate.env = {
        GITHUB_BASE_SHA: resolveBaseSha(root, gate.env.GITHUB_BASE_REF, ci === undefined),
      };
    }
  }
  return gates;
}

/** A successful wrapper cannot turn unavailable scanner evidence into a measurement. */
export function staticGateOutcome(code, output, executionOutcome = code === 0 ? "PASS" : "FAIL") {
  const incomplete =
    !["PASS", "FAIL"].includes(executionOutcome) ||
    /\b[\w.]+=(?:SKIP|INCOMPLETE)\b/.test(String(output));
  return { ok: code === 0 && !incomplete, evidenceState: incomplete ? "INCOMPLETE" : "COMPLETE" };
}
