#!/usr/bin/env node
/**
 * Least-privilege Doppler -> GitHub Actions secret & variable sync for padgett-andrew/*.
 *
 * Reads the portfolio manifest (configs/portfolio.json) and fetches secrets from
 * Doppler `portfolio-automation/prd` using a read-only Service Token (or CLI token),
 * syncing only the exact secrets/variables each repository requires.
 *
 * Zero third-party dependencies (Node.js built-ins only). Never prints secret values.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MANIFEST = path.resolve(__dirname, "..", "configs", "portfolio.json");

export const CONTROL_PLANE_REQUIRED_SECRETS = [
  "GEMINI_API_KEY",
  "PORTFOLIO_AUTOMATION_TOKEN",
  "PORTFOLIO_AUDIT_TOKEN",
];

export const CONSUMER_REQUIRED_SECRETS = [
  "AGENT_GH_TOKEN",
  "GEMINI_API_KEY",
  "PORTFOLIO_AUTOMATION_TOKEN",
];

export const OPTIONAL_AGENT_SECRETS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"];
export const CLOUDFLARE_OPTIONAL_SECRETS = ["CLOUDFLARE_API_TOKEN"];
export const CLOUDFLARE_OPTIONAL_VARIABLES = ["CLOUDFLARE_ACCOUNT_ID"];
export const PORTFOLIO_VARIABLES = ["PORTFOLIO_PROJECT_NUMBER"];

export function isCloudflareRepo(repo) {
  return String(repo?.stack ?? "")
    .trim()
    .endsWith("-cf");
}

const VALUE_FLAGS = {
  "--manifest": (opts, v) => {
    opts.manifestPath = v;
  },
  "--project": (opts, v) => {
    opts.project = v;
  },
  "--config": (opts, v) => {
    opts.config = v;
  },
  "--repo": (opts, v) => {
    opts.repo = v.trim();
  },
  "--key": (opts, v) => {
    opts.key = v.trim().toUpperCase();
  },
  "--summary-file": (opts, v) => {
    opts.summaryFile = v;
  },
};

export function parseArgs(argv) {
  const opts = {
    manifestPath: DEFAULT_MANIFEST,
    project: "portfolio-automation",
    config: "prd",
    repo: "",
    key: "",
    dryRun: false,
    summaryFile: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      opts.dryRun = true;
      continue;
    }
    const handler = VALUE_FLAGS[arg];
    if (handler && argv[i + 1]) {
      handler(opts, argv[++i]);
    }
  }
  return opts;
}

export function loadPortfolioManifest(manifestPath = DEFAULT_MANIFEST) {
  const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!parsed || typeof parsed.owner !== "string" || !Array.isArray(parsed.repos)) {
    throw new Error(`Invalid portfolio manifest at ${manifestPath}`);
  }
  return parsed;
}

export async function fetchDopplerSecrets({
  token,
  project = "portfolio-automation",
  config = "prd",
  fetchImpl = fetch,
}) {
  const trimmed = String(token ?? "").trim();
  if (!trimmed) {
    throw new Error("Missing DOPPLER_PORTFOLIO_TOKEN / DOPPLER_TOKEN environment variable");
  }
  const isServiceToken = trimmed.startsWith("dp.st.");
  const qs = isServiceToken
    ? "format=json"
    : `project=${encodeURIComponent(project)}&config=${encodeURIComponent(config)}&format=json`;
  const url = `https://api.doppler.com/v3/configs/config/secrets/download?${qs}`;
  const res = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${trimmed}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch secrets from Doppler (HTTP ${res.status})`);
  }
  const data = await res.json();
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Unexpected Doppler response payload (expected JSON object)");
  }
  return data;
}

function collectKeyOps({ fullRepo, kind, keys, required, dopplerSecrets, targetKey }) {
  const ops = [];
  const missing = [];
  for (const key of keys) {
    if (targetKey && key !== targetKey) continue;
    const value = String(dopplerSecrets[key] ?? "").trim();
    if (!value) {
      if (required) missing.push(`${fullRepo}:${key}`);
      continue;
    }
    ops.push({ repo: fullRepo, kind, key, value });
  }
  return { ops, missing };
}

function planRepoOperations({ fullRepo, isControlPlane, isCloudflare, dopplerSecrets, targetKey }) {
  const groups = [
    {
      kind: "secret",
      keys: isControlPlane ? CONTROL_PLANE_REQUIRED_SECRETS : CONSUMER_REQUIRED_SECRETS,
      required: true,
    },
    { kind: "secret", keys: OPTIONAL_AGENT_SECRETS, required: false },
    { kind: "variable", keys: PORTFOLIO_VARIABLES, required: true },
  ];
  if (isCloudflare) {
    groups.push(
      { kind: "secret", keys: CLOUDFLARE_OPTIONAL_SECRETS, required: false },
      { kind: "variable", keys: CLOUDFLARE_OPTIONAL_VARIABLES, required: false }
    );
  }
  const ops = [];
  const missing = [];
  for (const group of groups) {
    const res = collectKeyOps({ fullRepo, ...group, dopplerSecrets, targetKey });
    ops.push(...res.ops);
    missing.push(...res.missing);
  }
  return { ops, missing };
}

export function planPortfolioSync({ manifest, dopplerSecrets, repoFilter = "", keyFilter = "" }) {
  const owner = manifest.owner;
  const targetRepo = String(repoFilter ?? "").trim();
  const targetKey = String(keyFilter ?? "")
    .trim()
    .toUpperCase();

  const repos = targetRepo
    ? manifest.repos.filter((r) => r.name === targetRepo || `${owner}/${r.name}` === targetRepo)
    : manifest.repos;

  if (targetRepo && repos.length === 0) {
    throw new Error(`Repository "${targetRepo}" not found in portfolio manifest`);
  }

  const operations = [];
  const missingRequired = [];
  for (const repo of repos) {
    const res = planRepoOperations({
      fullRepo: `${owner}/${repo.name}`,
      isControlPlane: repo.name === "workflows",
      isCloudflare: isCloudflareRepo(repo),
      dopplerSecrets,
      targetKey,
    });
    operations.push(...res.ops);
    missingRequired.push(...res.missing);
  }
  return { operations, missingRequired };
}

function defaultRunGh(args, { input } = {}) {
  execFileSync("gh", args, {
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export function executeSyncPlan({
  operations,
  dryRun = false,
  runGh = defaultRunGh,
  isGitHubActions = process.env.GITHUB_ACTIONS === "true",
}) {
  const results = [];
  for (const op of operations) {
    if (isGitHubActions && op.kind === "secret") {
      for (const line of String(op.value).split(/\r?\n/)) {
        if (line.length >= 4) console.log(`::add-mask::${line}`);
      }
    }
    if (!dryRun) {
      if (op.kind === "secret") {
        runGh(["secret", "set", op.key, "--repo", op.repo], {
          input: op.value,
        });
      } else {
        runGh(["variable", "set", op.key, "--body", op.value, "--repo", op.repo]);
      }
    }
    results.push({
      repo: op.repo,
      kind: op.kind,
      key: op.key,
      status: dryRun ? "dry-run" : "synced",
    });
  }
  return results;
}

export function formatSummaryMarkdown(results, { dryRun = false } = {}) {
  const byRepo = new Map();
  for (const row of results) {
    const entry = byRepo.get(row.repo) ?? { secrets: [], variables: [] };
    if (row.kind === "secret") entry.secrets.push(row.key);
    else entry.variables.push(row.key);
    byRepo.set(row.repo, entry);
  }
  const lines = [
    `## Portfolio Secrets Sync (${dryRun ? "Dry Run" : "Applied"})`,
    "",
    "| Repository | Secrets | Variables |",
    "| --- | --- | --- |",
  ];
  for (const [repo, entry] of byRepo.entries()) {
    const secs = entry.secrets.map((k) => `\`${k}\``).join(", ") || "—";
    const vars = entry.variables.map((k) => `\`${k}\``).join(", ") || "—";
    lines.push(`| \`${repo}\` | ${secs} | ${vars} |`);
  }
  lines.push("", `Total operations: **${results.length}**`);
  return `${lines.join("\n")}\n`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const manifest = loadPortfolioManifest(opts.manifestPath);
  const token = process.env.DOPPLER_PORTFOLIO_TOKEN || process.env.DOPPLER_TOKEN || "";
  const dopplerSecrets = await fetchDopplerSecrets({
    token,
    project: opts.project,
    config: opts.config,
  });
  const { operations, missingRequired } = planPortfolioSync({
    manifest,
    dopplerSecrets,
    repoFilter: opts.repo,
    keyFilter: opts.key,
  });
  if (missingRequired.length > 0) {
    throw new Error(
      `Missing required keys in Doppler ${opts.project}/${opts.config}: ${missingRequired.join(", ")}`
    );
  }
  const results = executeSyncPlan({ operations, dryRun: opts.dryRun });
  const md = formatSummaryMarkdown(results, { dryRun: opts.dryRun });
  process.stdout.write(md);
  const summaryTarget = opts.summaryFile || process.env.GITHUB_STEP_SUMMARY || "";
  if (summaryTarget) {
    fs.appendFileSync(summaryTarget, md, "utf8");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
