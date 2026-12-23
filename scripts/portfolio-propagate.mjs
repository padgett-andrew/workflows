#!/usr/bin/env node
/**
 * Hybrid deterministic + agentic fleet PR propagation.
 * Applies deterministic package, .node-version, and theme-init.js bumps first
 * (zero LLM spend when verify passes), falling back to run-headless-agent.mjs
 * only when verification fails, with fail-closed forbidden-path enforcement.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkForbiddenPaths, tailLines } from "./agent-prompt-builder.mjs";
import { auditRepo, extractDriftedRepos, resolveNodeVersionPaths } from "./portfolio-audit.mjs";
import { listChangedFiles as listRepoFiles, resolveBaseRef } from "./run-headless-agent.mjs";

const WORKFLOWS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FLEET_BRANCH_PREFIX = "chore/fleet-bump-";

const PACKAGE_SPECS = [
  ["decision-engine", "@apadgett/decision-engine", "decision-lab", "decisionEngineTag"],
  ["design", "@apadgett/design", "padgett-design", "designTag"],
  ["standards", "@apadgett/standards", "workflows", "standardsTag"],
];

function execText(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
}

function buildFleetBranchName(packageBumps, nodeBump) {
  const parts = packageBumps.map((b) => `${b.reason}-${b.targetTag}`);
  if (nodeBump) parts.push(`node-${nodeBump.targetMajor}`);
  const slug = parts
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-");
  return `${FLEET_BRANCH_PREFIX}${slug.replace(/^-|-$/g, "").slice(0, 64) || "update"}`;
}

export function planRepoBumps(driftItem, manifest = {}, options = {}) {
  const packageFilter = typeof options === "string" ? options : (options.packageFilter ?? "");
  const owner = driftItem.owner ?? manifest.owner ?? "padgett-andrew";
  const targets = driftItem.targets ?? {};
  const reasons = new Set(
    (driftItem.driftReasons ?? []).filter(
      (r) => !r.includes("api-error") && (!packageFilter || r === packageFilter)
    )
  );

  const packageBumps = [];
  for (const [reason, packageName, sourceRepo, key] of PACKAGE_SPECS) {
    if (!reasons.has(reason)) continue;
    const targetTag = targets[key] ?? manifest[`expected${key[0].toUpperCase()}${key.slice(1)}`];
    if (!targetTag) continue;
    const spec = `github:${owner}/${sourceRepo}#${targetTag}`;
    packageBumps.push({ reason, packageName, sourceRepo, targetTag, spec });
  }

  const nodeTarget = targets.nodeMajor ?? manifest.expectedNodeMajor;
  const nodeBump =
    reasons.has("node") && nodeTarget ? { reason: "node", targetMajor: String(nodeTarget) } : null;
  const packageDirs = driftItem.packageDirs?.length ? [...driftItem.packageDirs] : ["."];
  const titleItems = packageBumps.map((b) => `${b.packageName} to ${b.targetTag}`);
  if (nodeBump) titleItems.push(`Node to ${nodeBump.targetMajor}`);

  const core = { owner, repo: driftItem.name, packageDirs, packageBumps, nodeBump };
  return {
    ...core,
    nodeVersionPaths: resolveNodeVersionPaths({ ...driftItem, packageDirs }),
    verifyCommand: driftItem.verifyCommand || "npm run verify",
    syncThemeInit: packageBumps.some((b) => b.reason === "design"),
    branchName: buildFleetBranchName(packageBumps, nodeBump),
    title: `chore(fleet): bump ${titleItems.join(", ")}`,
    hasActions: packageBumps.length > 0 || Boolean(nodeBump),
  };
}

export function syncThemeInitFiles(repoDir, plan) {
  const changed = [];
  if (!plan.syncThemeInit) return changed;

  for (const dir of plan.packageDirs ?? ["."]) {
    const base = dir === "." ? repoDir : path.join(repoDir, dir);
    const src = path.join(base, "node_modules/@apadgett/design/src/theme-init.js");
    const dst = path.join(base, "public/theme-init.js");
    if (!fs.existsSync(src) || !fs.existsSync(dst)) continue;
    const content = fs.readFileSync(src, "utf8");
    if (content !== fs.readFileSync(dst, "utf8")) {
      fs.writeFileSync(dst, content, "utf8");
      changed.push(path.relative(repoDir, dst).replace(/\\/g, "/"));
    }
  }
  return changed;
}

function bumpPackageJsonFile(repoDir, dir, packageBumps) {
  const rel = dir === "." ? "package.json" : `${dir}/package.json`;
  const abs = path.join(repoDir, rel);
  if (!fs.existsSync(abs)) return [];

  const pkg = JSON.parse(fs.readFileSync(abs, "utf8"));
  const applied = [];
  for (const bump of packageBumps) {
    for (const sec of ["dependencies", "devDependencies"]) {
      const cur = pkg[sec]?.[bump.packageName];
      if (!cur) continue;
      const hash = typeof cur === "string" ? cur.lastIndexOf("#") : -1;
      const next = hash >= 0 ? `${cur.slice(0, hash)}#${bump.targetTag}` : bump.spec;
      if (next !== cur) {
        pkg[sec][bump.packageName] = next;
        applied.push({ file: rel, target: bump.packageName, from: cur, to: next });
      }
    }
  }
  if (applied.length > 0) fs.writeFileSync(abs, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
  return applied;
}

function bumpNodeVersionFiles(repoDir, plan) {
  if (!plan.nodeBump) return [];
  const target = plan.nodeBump.targetMajor;
  const candidates = plan.nodeVersionPaths ?? [".node-version"];
  const existing = candidates.filter((rel) => fs.existsSync(path.join(repoDir, rel)));
  const targets = existing.length > 0 ? existing : [candidates[0] ?? ".node-version"];

  const applied = [];
  for (const rel of targets) {
    const abs = path.join(repoDir, rel);
    const prev = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8").trim() : "";
    if (prev.replace(/^v/, "").split(".")[0] !== target) {
      fs.writeFileSync(abs, `${target}\n`, "utf8");
      applied.push({ file: rel, target: ".node-version", from: prev || "missing", to: target });
    }
  }
  return applied;
}

export function applyDeterministicBumps(repoDir, plan) {
  const applied = [];
  const touchedPackageDirs = [];
  for (const dir of plan.packageDirs ?? ["."]) {
    const pkgApplied = bumpPackageJsonFile(repoDir, dir, plan.packageBumps ?? []);
    if (pkgApplied.length > 0) {
      touchedPackageDirs.push(dir);
      applied.push(...pkgApplied);
    }
  }
  applied.push(...bumpNodeVersionFiles(repoDir, plan));
  for (const file of syncThemeInitFiles(repoDir, plan)) {
    applied.push({ file, target: "theme-init.js", from: "drifted", to: "synced" });
  }
  return { changedFiles: [...new Set(applied.map((a) => a.file))], applied, touchedPackageDirs };
}

export function buildFleetPrBody(plan, { usedAgentFallback = false, verifyPassed = false } = {}) {
  const lines = ["## Automated Fleet Standards Propagation", "", "### Planned Updates"];
  for (const b of plan.packageBumps ?? []) {
    lines.push(`- \`${b.packageName}\` -> \`${b.targetTag}\` (\`${b.spec}\`)`);
  }
  if (plan.nodeBump) lines.push(`- \`.node-version\` -> \`${plan.nodeBump.targetMajor}\``);
  if (plan.syncThemeInit) {
    lines.push("- Synced `public/theme-init.js` from `@apadgett/design` (where present)");
  }

  lines.push("", "### Verification", `- Command: \`${plan.verifyCommand}\``);
  if (!usedAgentFallback && verifyPassed) {
    lines.push("- Result: Passed deterministically (zero LLM fallback invoked).");
  } else {
    const msg = verifyPassed
      ? "Deterministic verify failed; headless agent fallback repaired the regression and verify passed."
      : "Verification failed after upgrade attempt.";
    lines.push(
      `- Result: ${msg}`,
      "- Review policy: Flagged with `agent-review`; auto-merge disabled."
    );
  }
  return `${lines.join("\n")}\n`;
}

function buildRegressionRepairPrompt(plan, verifyOutput) {
  const pkg = plan.packageBumps.map((b) => `${b.packageName}@${b.targetTag}`).join(", ");
  const target = `${pkg || "fleet standards"}${plan.nodeBump ? ` + Node ${plan.nodeBump.targetMajor}` : ""}`;
  return `Fix the upgrade regression from bumping ${target} in ${plan.owner}/${plan.repo}.\nStay strictly scoped to dependency compatibility. Do NOT modify .github/workflows/** or .githooks/**.\n\`${plan.verifyCommand}\` failed:\n\`\`\`\n${tailLines(verifyOutput, 120)}\n\`\`\``;
}

const readJson = (p) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null);

export function createDefaultClient(exec = execText) {
  const gh = (args) => exec("gh", args);
  const git = (cwd, args) => exec("git", args, { cwd });
  const baseRefs = new Map();
  const listChangedFiles = (cwd, baseRef) =>
    listRepoFiles({ cwd, baseRef: baseRef || baseRefs.get(cwd) || "HEAD", runCommand: exec });
  return {
    findOpenFleetPr(owner, repo) {
      const args = ["pr", "list", "--repo", `${owner}/${repo}`, "--state", "open"];
      const out = gh([...args, "--json", "number,headRefName,url"]).trim();
      const prs = out ? JSON.parse(out) : [];
      return prs.find((p) => String(p.headRefName ?? "").startsWith(FLEET_BRANCH_PREFIX)) ?? null;
    },
    cloneRepo: (o, r, dir) => gh(["repo", "clone", `${o}/${r}`, dir, "--", "--depth=1"]),
    prepareBranch(dir, branch, isExisting) {
      if (isExisting) {
        const refspec = `refs/heads/${branch}:refs/remotes/origin/${branch}`;
        git(dir, ["fetch", "--depth=1", "origin", refspec]);
      }
      git(dir, ["checkout", "-B", branch]);
      baseRefs.set(dir, resolveBaseRef({ cwd: dir, runCommand: exec }));
    },
    installDeps(repoDir, packageDirs) {
      for (const dir of packageDirs) {
        const cwd = dir === "." ? repoDir : path.join(repoDir, dir);
        exec("npm", ["install", "--no-audit", "--no-fund", "--allow-git=all"], { cwd });
        const hasAssets = Boolean(
          readJson(path.join(cwd, "package.json"))?.scripts?.["build:assets"]
        );
        if (hasAssets) exec("npm", ["run", "build:assets"], { cwd });
      }
    },
    runVerify(cwd, verifyCommand) {
      try {
        const output = exec("bash", ["-euo", "pipefail", "-c", verifyCommand], { cwd });
        return { ok: true, output };
      } catch (err) {
        const output = [err?.stdout, err?.stderr, err?.message].filter(Boolean).join("\n");
        return { ok: false, output };
      }
    },
    runAgentFallback({ repoDir, plan, provider, prompt }) {
      const runner = path.join(WORKFLOWS_ROOT, "scripts/run-headless-agent.mjs");
      const resPath = path.join(os.tmpdir(), `fleet-${crypto.randomBytes(6).toString("hex")}.json`);
      const ref = baseRefs.get(repoDir);
      const args = [runner, "--repo-dir", repoDir, "--provider", provider || "auto"];
      args.push("--verify", plan.verifyCommand, "--max-turns", "15", "--max-verify-retries", "1");
      args.push("--result-path", resPath, ...(ref ? ["--base-ref", ref] : []));
      try {
        const env = { ...process.env, AGENT_PROMPT: prompt };
        exec(process.execPath, args, { cwd: repoDir, env });
        return readJson(resPath) ?? { ok: true };
      } catch (err) {
        const msg = [err?.stderr, err?.message].filter(Boolean).join("\n");
        const reason = msg.match(/reason=([a-z0-9_-]+)/i)?.[1] ?? "error";
        return readJson(resPath) ?? { ok: false, reason, error: msg };
      } finally {
        fs.rmSync(resPath, { force: true });
      }
    },
    listChangedFiles,
    hasChanges: (dir, baseRef) => listChangedFiles(dir, baseRef).length > 0,
    commitAndPush(dir, branch, msg, force) {
      git(dir, ["add", "-A"]);
      if (git(dir, ["diff", "--cached", "--name-only"]).trim()) git(dir, ["commit", "-m", msg]);
      const push = force ? ["push", "--force-with-lease"] : ["push"];
      git(dir, [...push, "-u", "origin", branch]);
    },
    upsertPr({ owner, repo, branchName, existingPr, title, body, labels, draft }) {
      const isEdit = Boolean(existingPr?.number);
      const head = isEdit
        ? ["pr", "edit", String(existingPr.number)]
        : ["pr", "create", "--head", branchName];
      const args = [...head, "--repo", `${owner}/${repo}`, "--title", title, "--body", body];
      for (const label of labels) args.push(isEdit ? "--add-label" : "--label", label);
      if (!isEdit && draft) args.push("--draft");
      const out = gh(args).trim();
      if (isEdit) return { number: existingPr.number, url: existingPr.url ?? "" };
      const match = out.match(/\/pull\/(\d+)/);
      return { number: match ? Number.parseInt(match[1], 10) : null, url: out };
    },
    enableAutomerge: (o, r, num) =>
      gh(["pr", "merge", String(num), "--repo", `${o}/${r}`, "--auto", "--squash"]),
  };
}

function blockedOutcome(repo, branchName, usedAgentFallback, violations) {
  const base = { repo, status: "blocked-forbidden-paths", branchName, usedAgentFallback };
  return { ...base, verifyPassed: false, automerged: false, forbiddenViolations: violations };
}

function publishFleetPr(plan, ctx) {
  const { repoDir, branchName, existingPr, usedAgentFallback, verifyOk, client } = ctx;
  client.commitAndPush(repoDir, branchName, plan.title, Boolean(existingPr));
  const canAutomerge = Boolean(ctx.allowAutomerge) && !usedAgentFallback && verifyOk;
  const labels = usedAgentFallback || !verifyOk ? ["drift", "agent-review"] : ["drift"];
  if (canAutomerge) labels.push("agent-automerge");
  const body = buildFleetPrBody(plan, { usedAgentFallback, verifyPassed: verifyOk });
  const prInput = { owner: plan.owner, repo: plan.repo, branchName, existingPr };
  const pr = client.upsertPr({ ...prInput, title: plan.title, body, labels, draft: !verifyOk });
  if (canAutomerge && pr?.number) client.enableAutomerge(plan.owner, plan.repo, pr.number);

  let status = "pr-verify-failed";
  if (verifyOk) status = usedAgentFallback ? "pr-agent-review" : "pr-opened";
  const prInfo = { prNumber: pr?.number ?? null, prUrl: pr?.url ?? null, labels };
  const state = { usedAgentFallback, verifyPassed: verifyOk, automerged: canAutomerge };
  return { repo: plan.repo, status, branchName, ...prInfo, ...state };
}

function propagateSingleRepo(plan, { allowAutomerge, provider, client }) {
  const existingPr = client.findOpenFleetPr(plan.owner, plan.repo);
  const branchName = existingPr?.headRefName || plan.branchName;
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), `fleet-prop-${plan.repo}-`));
  try {
    client.cloneRepo(plan.owner, plan.repo, repoDir);
    client.prepareBranch(repoDir, branchName, Boolean(existingPr));
    const bumpRes = applyDeterministicBumps(repoDir, plan);
    if (plan.packageBumps.length > 0 && bumpRes.touchedPackageDirs.length > 0) {
      client.installDeps(repoDir, bumpRes.touchedPackageDirs);
      syncThemeInitFiles(repoDir, plan);
    }

    let verify = client.runVerify(repoDir, plan.verifyCommand);
    let usedAgentFallback = false;
    if (!verify.ok) {
      const prompt = buildRegressionRepairPrompt(plan, verify.output);
      const fbReq = { repoDir, plan, provider, prompt, verifyOutput: verify.output };
      const fb = client.runAgentFallback(fbReq);
      usedAgentFallback = true;
      if (fb?.reason === "forbidden_paths") {
        return blockedOutcome(plan.repo, branchName, true, fb.forbiddenViolations ?? []);
      }
      verify = client.runVerify(repoDir, plan.verifyCommand);
    }

    const forbidden = checkForbiddenPaths(client.listChangedFiles(repoDir));
    if (!forbidden.ok) {
      return blockedOutcome(plan.repo, branchName, usedAgentFallback, forbidden.violations);
    }
    if (!client.hasChanges(repoDir)) {
      const verifyPassed = verify.ok;
      return { repo: plan.repo, status: "no-changes", branchName, usedAgentFallback, verifyPassed };
    }
    const ctx = { repoDir, branchName, existingPr, allowAutomerge, usedAgentFallback };
    return publishFleetPr(plan, { ...ctx, verifyOk: verify.ok, client });
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
}

export function propagateFleet(opts = {}) {
  const merged = { ...createDefaultClient(), ...opts.client };
  if (opts.client?.hasChanges && !opts.client.listChangedFiles) merged.listChangedFiles = () => [];
  const manifestFile = path.resolve(opts.manifestPath ?? "configs/portfolio.json");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  const audit = (r) => auditRepo(manifest, r, merged.auditClient);
  const drifted = merged.discoverDrifted
    ? merged.discoverDrifted(manifest)
    : extractDriftedRepos(manifest, manifest.repos.map(audit));

  const results = [];
  const allow = Boolean(opts.allowAutomerge);
  const runOpts = { allowAutomerge: allow, provider: opts.provider ?? "auto", client: merged };
  for (const item of drifted) {
    if (opts.repoFilter && item.name !== opts.repoFilter) continue;
    const plan = planRepoBumps(item, manifest, { packageFilter: opts.packageFilter ?? "" });
    if (!plan.hasActions) continue;
    results.push(
      opts.dryRun
        ? { repo: plan.repo, status: "dry-run", branchName: plan.branchName, plan }
        : propagateSingleRepo(plan, runOpts)
    );
  }
  return results;
}

export function parseCliArgs(argv) {
  const opts = { manifestPath: "configs/portfolio.json", repoFilter: "", packageFilter: "" };
  Object.assign(opts, { dryRun: false, allowAutomerge: false, provider: "auto" });
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--allow-automerge") opts.allowAutomerge = true;
    else if (arg === "--repo" && argv[i + 1]) opts.repoFilter = argv[++i];
    else if (arg === "--package" && argv[i + 1]) opts.packageFilter = argv[++i];
    else if (arg === "--provider" && argv[i + 1]) opts.provider = argv[++i];
    else if (!arg.startsWith("-")) opts.manifestPath = arg;
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const out = propagateFleet(parseCliArgs(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}
