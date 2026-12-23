#!/usr/bin/env node
/**
 * Reads configs/portfolio.json and audits cross-repo drift across
 * .node-version, @apadgett/design, @apadgett/standards, @apadgett/decision-engine,
 * and workflows@vX. Supports `--health-matrix` and `--json`.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function classifyGhError(err) {
  const stderr = typeof err?.stderr === "string" ? err.stderr : "";
  const message = err instanceof Error ? err.message : String(err);
  const combined = `${stderr}\n${message}`;
  if (/\b404\b|HTTP 404|Not Found/i.test(combined)) {
    return { status: "not_found", message: combined.trim() };
  }
  return { status: "error", message: combined.trim() };
}

function ghApi(endpoint, jqExpr) {
  return execFileSync("gh", ["api", endpoint, "--jq", jqExpr], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function defaultFetchFile(owner, repo, filePath) {
  try {
    const out = ghApi(`repos/${owner}/${repo}/contents/${filePath}`, ".content");
    return {
      status: "ok",
      content: out ? Buffer.from(out.replace(/\s+/g, ""), "base64").toString("utf8") : "",
    };
  } catch (err) {
    return classifyGhError(err);
  }
}

function defaultListWorkflowFiles(owner, repo) {
  try {
    const out = ghApi(`repos/${owner}/${repo}/contents/.github/workflows`, ".[].path");
    return { status: "ok", files: out ? out.split("\n").filter((p) => /\.ya?ml$/.test(p)) : [] };
  } catch (err) {
    return classifyGhError(err);
  }
}

function defaultCheckRepoAccess(owner, repo) {
  try {
    ghApi(`repos/${owner}/${repo}`, ".name");
    return { status: "ok" };
  } catch (err) {
    const classified = classifyGhError(err);
    if (classified.status === "not_found" || /\b403\b|Forbidden/i.test(classified.message)) {
      return { status: "inaccessible", message: classified.message };
    }
    return classified;
  }
}

const DEFAULT_CLIENT = {
  checkRepoAccess: defaultCheckRepoAccess,
  fetchFile: defaultFetchFile,
  listWorkflowFiles: defaultListWorkflowFiles,
};

export function extractTag(spec) {
  if (!spec || typeof spec !== "string") return null;
  const hashIdx = spec.lastIndexOf("#");
  return hashIdx >= 0 ? spec.slice(hashIdx + 1) : spec;
}

export function extractWorkflowRefs(yamlText, owner = "padgett-andrew") {
  const refs = new Set();
  const escapedOwner = escapeRegex(owner);
  const re = new RegExp(`${escapedOwner}/workflows/[^@\\s"']+@([^\\s#"']+)`, "g");
  for (const line of String(yamlText).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutComment = line.replace(/(?:^|\s)#.*$/, "");
    for (const m of withoutComment.matchAll(re)) {
      refs.add(m[1]);
    }
  }
  return [...refs].sort();
}

export function extractHealthEndpoints(manifest) {
  const endpoints = [];
  for (const repo of manifest.repos ?? []) {
    if (!repo.health) continue;
    const entries = Array.isArray(repo.health) ? repo.health : [repo.health];
    for (const entry of entries) {
      if (!entry?.url || entry.enabled === false) continue;
      endpoints.push({
        name: entry.name || repo.name,
        url: entry.url,
        expected_json_field: entry.expectedJsonField ?? "",
        expected_json_values: entry.expectedJsonValues ?? "ok,healthy",
      });
    }
  }
  return endpoints;
}

export function buildManifestTargets(manifest) {
  return {
    nodeMajor: manifest.expectedNodeMajor,
    workflowsRef: manifest.expectedWorkflowsRef,
    standardsTag: manifest.expectedStandardsTag,
    designTag: manifest.expectedDesignTag,
    decisionEngineTag: manifest.expectedDecisionEngineTag ?? null,
  };
}

export function extractDriftedRepos(manifest, rows) {
  const repoByName = new Map((manifest.repos ?? []).map((r) => [r.name, r]));
  const targets = buildManifestTargets(manifest);
  return rows
    .filter((row) => row.drifted)
    .map((row) => {
      const repo = repoByName.get(row.name) ?? {};
      return {
        owner: manifest.owner,
        name: row.name,
        tier: row.tier,
        stack: repo.stack ?? row.stack ?? "unknown",
        packageDirs: repo.packageDirs ?? row.packageDirs ?? [],
        verifyCommand: repo.verifyCommand ?? row.verifyCommand ?? "npm run verify",
        driftReasons: [...(row.driftReasons ?? [])],
        targets,
      };
    });
}

export function formatAuditMarkdown(manifest, rows) {
  const engineTarget = manifest.expectedDecisionEngineTag
    ? ` · \`@apadgett/decision-engine#${manifest.expectedDecisionEngineTag}\``
    : "";
  const lines = [
    "# Weekly Portfolio Standards Audit",
    "",
    `Targets: Node \`${manifest.expectedNodeMajor}\` · workflows \`@${manifest.expectedWorkflowsRef}\` · \`@apadgett/standards#${manifest.expectedStandardsTag}\` · \`@apadgett/design#${manifest.expectedDesignTag}\`${engineTarget}`,
    "",
    "| Repo | Tier | Node | workflows | @apadgett/standards | @apadgett/design | @apadgett/decision-engine | Status |",
    "| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
  ];
  for (const r of rows) {
    lines.push(
      `| \`${r.name}\` | T${r.tier} | ${r.node} | ${r.workflows} | ${r.standards} | ${r.design} | ${r.decisionEngine ?? "n/a"} | ${r.status} |`
    );
  }
  return `${lines.join("\n")}\n`;
}

export function resolveNodeVersionPaths(repo) {
  if (repo.nodeVersionFile) return [repo.nodeVersionFile];
  const candidates = [".node-version"];
  for (const dir of repo.packageDirs ?? []) {
    if (dir && dir !== ".") candidates.push(`${dir}/.node-version`);
  }
  return [...new Set(candidates)];
}

function checkNodeDrift(manifest, repo, client, driftReasons) {
  if (!repo.usesNode) return "n/a";
  let sawError = false;
  for (const nodePath of resolveNodeVersionPaths(repo)) {
    const res = client.fetchFile(manifest.owner, repo.name, nodePath);
    if (res.status === "error") {
      sawError = true;
      continue;
    }
    if (res.status === "ok") {
      const major = res.content.trim().replace(/^v/, "").split(".")[0] || null;
      if (major !== manifest.expectedNodeMajor) driftReasons.push("node");
      return major ? `\`${major}\`` : "missing";
    }
  }
  if (sawError) {
    driftReasons.push("node(api-error)");
    return "api-error";
  }
  driftReasons.push("node");
  return "missing";
}

function checkWorkflowDrift(manifest, repo, client, driftReasons) {
  if (!repo.usesWorkflows) return "n/a";
  const listRes = client.listWorkflowFiles(manifest.owner, repo.name);
  if (listRes.status === "error") {
    driftReasons.push("workflows(api-error)");
    return "api-error";
  }
  if (listRes.status === "not_found") {
    driftReasons.push("workflows");
    return "none";
  }

  const refs = new Set();
  let sawError = false;
  for (const p of listRes.files) {
    const fileRes = client.fetchFile(manifest.owner, repo.name, p);
    if (fileRes.status === "error") {
      sawError = true;
      continue;
    }
    if (fileRes.status !== "ok") continue;
    for (const ref of extractWorkflowRefs(fileRes.content, manifest.owner)) {
      refs.add(ref);
    }
  }

  const list = [...refs].sort();
  if (sawError) {
    driftReasons.push("workflows(api-error)");
    return list.length > 0 ? `${list.map((r) => `\`@${r}\``).join(", ")} (partial)` : "api-error";
  }
  if (list.length === 0 || list.some((r) => r !== manifest.expectedWorkflowsRef)) {
    driftReasons.push("workflows");
  }
  return list.length > 0 ? list.map((r) => `\`@${r}\``).join(", ") : "none";
}

export function readPackageDepTags(owner, repo, pkgName, client = DEFAULT_CLIENT) {
  const tags = new Set();
  let sawError = false;
  let sawInvalidJson = false;

  for (const dir of repo.packageDirs ?? ["."]) {
    const filePath = dir === "." ? "package.json" : `${dir}/package.json`;
    const res = client.fetchFile(owner, repo.name, filePath);
    if (res.status === "error") {
      sawError = true;
      continue;
    }
    if (res.status !== "ok") continue;
    try {
      const pkg = JSON.parse(res.content);
      const spec = pkg.dependencies?.[pkgName] ?? pkg.devDependencies?.[pkgName];
      if (spec) {
        const tag = extractTag(spec);
        if (tag) tags.add(tag);
      }
    } catch {
      sawInvalidJson = true;
    }
  }

  return { tags: [...tags].sort(), sawError, sawInvalidJson };
}

function checkDepDrift(owner, repo, enabled, pkgName, expectedTag, reason, client, driftReasons) {
  if (!enabled) return "n/a";
  const { tags, sawError, sawInvalidJson } = readPackageDepTags(owner, repo, pkgName, client);
  if (sawError) {
    driftReasons.push(`${reason}(api-error)`);
    return tags.length > 0 ? `${tags.map((t) => `\`${t}\``).join(", ")} (partial)` : "api-error";
  }
  if (sawInvalidJson) {
    driftReasons.push(reason);
    return "invalid-json";
  }
  if (tags.length === 0) {
    driftReasons.push(reason);
    return "missing";
  }
  if (tags.some((t) => t !== expectedTag)) {
    driftReasons.push(reason);
  }
  return tags.map((t) => `\`${t}\``).join(", ");
}

function skippedRow(repo, status, errored) {
  const dash = "—";
  return {
    name: repo.name,
    tier: repo.tier,
    node: dash,
    workflows: dash,
    standards: dash,
    design: dash,
    decisionEngine: dash,
    status,
    driftReasons: [],
    drifted: false,
    errored,
  };
}

export function auditRepo(manifest, repo, client = DEFAULT_CLIENT) {
  const access = client.checkRepoAccess(manifest.owner, repo.name);
  if (access.status === "inaccessible") {
    return skippedRow(repo, "skipped (private/no token)", false);
  }
  if (access.status === "error") return skippedRow(repo, "api-error", true);

  const driftReasons = [];
  const node = checkNodeDrift(manifest, repo, client, driftReasons);
  const workflows = checkWorkflowDrift(manifest, repo, client, driftReasons);
  const check = (on, pkg, tag, key) =>
    checkDepDrift(manifest.owner, repo, on, pkg, tag, key, client, driftReasons);
  const standards = check(
    repo.usesStandards,
    "@apadgett/standards",
    manifest.expectedStandardsTag,
    "standards"
  );
  const design = check(repo.usesDesign, "@apadgett/design", manifest.expectedDesignTag, "design");
  const decisionEngine = check(
    Boolean(repo.usesDecisionEngine),
    "@apadgett/decision-engine",
    manifest.expectedDecisionEngineTag,
    "decision-engine"
  );

  return {
    name: repo.name,
    tier: repo.tier,
    node,
    workflows,
    standards,
    design,
    decisionEngine,
    status: driftReasons.length === 0 ? "ok" : `drift: ${driftReasons.join(", ")}`,
    driftReasons,
    drifted: driftReasons.length > 0,
    errored: driftReasons.some((r) => r.includes("api-error")),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const healthMatrixMode = args.includes("--health-matrix");
  const jsonMode = args.includes("--json");
  const manifestArg = args.find((a) => !a.startsWith("-")) || "configs/portfolio.json";
  const manifest = JSON.parse(fs.readFileSync(path.resolve(manifestArg), "utf8"));

  if (healthMatrixMode) {
    process.stdout.write(`${JSON.stringify(extractHealthEndpoints(manifest))}\n`);
    process.exit(0);
  }

  const rows = manifest.repos.map((repo) => auditRepo(manifest, repo));
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(extractDriftedRepos(manifest, rows), null, 2)}\n`);
    process.exit(0);
  }

  const markdown = formatAuditMarkdown(manifest, rows);
  process.stdout.write(markdown);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  }
  if (process.env.GITHUB_OUTPUT) {
    const hasDrift = rows.some((r) => r.drifted);
    const hasErrors = rows.some((r) => r.errored);
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `has_drift=${hasDrift}\nhas_errors=${hasErrors}\n`
    );
  }
  if (process.env.AUDIT_REPORT_FILE) {
    fs.writeFileSync(process.env.AUDIT_REPORT_FILE, markdown, "utf8");
  }
}
