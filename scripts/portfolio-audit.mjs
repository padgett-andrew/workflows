#!/usr/bin/env node
/**
 * Reads configs/portfolio.json and audits cross-repo drift across
 * .node-version, @apadgett/design, @apadgett/standards, and workflows@vX.
 *
 * Uses `gh api` when GH_TOKEN is present; skips inaccessible private repos
 * cleanly when run with a repo-scoped GITHUB_TOKEN.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function fetchFile(owner, repo, filePath) {
  try {
    const out = execFileSync(
      "gh",
      ["api", `repos/${owner}/${repo}/contents/${filePath}`, "--jq", ".content"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    ).trim();
    if (!out) return null;
    return Buffer.from(out.replace(/\s+/g, ""), "base64").toString("utf8");
  } catch {
    return null;
  }
}

function listWorkflowFiles(owner, repo) {
  try {
    const out = execFileSync(
      "gh",
      ["api", `repos/${owner}/${repo}/contents/.github/workflows`, "--jq", ".[].path"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    ).trim();
    return out ? out.split("\n").filter((p) => /\.ya?ml$/.test(p)) : [];
  } catch {
    return [];
  }
}

function repoAccessible(owner, repo) {
  try {
    execFileSync("gh", ["api", `repos/${owner}/${repo}`, "--jq", ".name"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return true;
  } catch {
    return false;
  }
}

export function extractTag(spec) {
  if (!spec || typeof spec !== "string") return null;
  const hashIdx = spec.lastIndexOf("#");
  return hashIdx >= 0 ? spec.slice(hashIdx + 1) : spec;
}

export function extractWorkflowRefs(yamlText, owner = "padgett-andrew") {
  const refs = new Set();
  const re = new RegExp(`${owner}/workflows/[^@\\s]+@([^\\s#]+)`, "g");
  for (const m of yamlText.matchAll(re)) {
    refs.add(m[1]);
  }
  return [...refs].sort();
}

export function formatAuditMarkdown(manifest, rows) {
  const lines = [
    "# Weekly Portfolio Standards Audit",
    "",
    `Targets: Node \`${manifest.expectedNodeMajor}\` · workflows \`@${manifest.expectedWorkflowsRef}\` · \`@apadgett/standards#${manifest.expectedStandardsTag}\` · \`@apadgett/design#${manifest.expectedDesignTag}\``,
    "",
    "| Repo | Tier | Node | workflows | @apadgett/standards | @apadgett/design | Status |",
    "| :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
  ];
  for (const r of rows) {
    lines.push(
      `| \`${r.name}\` | T${r.tier} | ${r.node} | ${r.workflows} | ${r.standards} | ${r.design} | ${r.status} |`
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

function checkNodeDrift(manifest, repo, driftReasons) {
  if (!repo.usesNode) return "n/a";
  let rawNode = null;
  for (const nodePath of resolveNodeVersionPaths(repo)) {
    rawNode = fetchFile(manifest.owner, repo.name, nodePath);
    if (rawNode !== null) break;
  }
  const major = rawNode?.trim().replace(/^v/, "").split(".")[0] ?? null;
  if (major !== manifest.expectedNodeMajor) driftReasons.push("node");
  return major ? `\`${major}\`` : "missing";
}

function checkWorkflowDrift(manifest, repo, driftReasons) {
  if (!repo.usesWorkflows) return "n/a";
  const refs = new Set();
  for (const p of listWorkflowFiles(manifest.owner, repo.name)) {
    const content = fetchFile(manifest.owner, repo.name, p);
    if (!content) continue;
    for (const ref of extractWorkflowRefs(content, manifest.owner)) refs.add(ref);
  }
  const list = [...refs].sort();
  if (list.length === 0 || list.some((r) => r !== manifest.expectedWorkflowsRef)) {
    driftReasons.push("workflows");
  }
  return list.length > 0 ? list.map((r) => `\`@${r}\``).join(", ") : "none";
}

function readPackageDepTag(owner, repo, pkgName) {
  for (const dir of repo.packageDirs ?? ["."]) {
    const raw = fetchFile(owner, repo.name, dir === "." ? "package.json" : `${dir}/package.json`);
    if (!raw) continue;
    try {
      const pkg = JSON.parse(raw);
      const spec = pkg.dependencies?.[pkgName] ?? pkg.devDependencies?.[pkgName];
      if (spec) return extractTag(spec);
    } catch {
      return "invalid-json";
    }
  }
  return null;
}

function checkDepDrift(owner, repo, enabled, pkgName, expectedTag, reason, driftReasons) {
  if (!enabled) return "n/a";
  const tag = readPackageDepTag(owner, repo, pkgName);
  if (tag !== expectedTag) driftReasons.push(reason);
  return tag ? `\`${tag}\`` : "missing";
}

function auditRepo(manifest, repo) {
  if (!repoAccessible(manifest.owner, repo.name)) {
    return {
      name: repo.name,
      tier: repo.tier,
      node: "—",
      workflows: "—",
      standards: "—",
      design: "—",
      status: "skipped (private/no token)",
      drifted: false,
    };
  }

  const driftReasons = [];
  const node = checkNodeDrift(manifest, repo, driftReasons);
  const workflows = checkWorkflowDrift(manifest, repo, driftReasons);
  const standards = checkDepDrift(
    manifest.owner,
    repo,
    repo.usesStandards,
    "@apadgett/standards",
    manifest.expectedStandardsTag,
    "standards",
    driftReasons
  );
  const design = checkDepDrift(
    manifest.owner,
    repo,
    repo.usesDesign,
    "@apadgett/design",
    manifest.expectedDesignTag,
    "design",
    driftReasons
  );

  return {
    name: repo.name,
    tier: repo.tier,
    node,
    workflows,
    standards,
    design,
    status: driftReasons.length === 0 ? "ok" : `drift: ${driftReasons.join(", ")}`,
    drifted: driftReasons.length > 0,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const manifestPath = path.resolve(process.argv[2] || "configs/portfolio.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const rows = manifest.repos.map((repo) => auditRepo(manifest, repo));
  const markdown = formatAuditMarkdown(manifest, rows);

  process.stdout.write(markdown);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  }
  if (process.env.GITHUB_OUTPUT) {
    const hasDrift = rows.some((r) => r.drifted);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `has_drift=${hasDrift}\n`);
  }
  if (process.env.AUDIT_REPORT_FILE) {
    fs.writeFileSync(process.env.AUDIT_REPORT_FILE, markdown, "utf8");
  }
}
