import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  executeSyncPlan,
  fetchDopplerSecrets,
  formatSummaryMarkdown,
  loadPortfolioManifest,
  parseArgs,
  planPortfolioSync,
} from "../scripts/sync-portfolio-secrets.mjs";
import { checkWorkflows } from "../src/check/workflows.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const MOCK_DOPPLER_SECRETS = {
  AGENT_GH_TOKEN: "ghp_agent_token_value",
  GEMINI_API_KEY: "AIza_gemini_value",
  PORTFOLIO_AUTOMATION_TOKEN: "ghp_automation_token_value",
  PORTFOLIO_AUDIT_TOKEN: "ghp_audit_token_value",
  PORTFOLIO_PROJECT_NUMBER: "2",
  CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
};

describe("sync-portfolio-secrets.mjs — least-privilege planning & execution", () => {
  it("plans least-privilege secrets and variables across portfolio repos", () => {
    const manifest = loadPortfolioManifest();
    const { operations, missingRequired } = planPortfolioSync({
      manifest,
      dopplerSecrets: MOCK_DOPPLER_SECRETS,
    });

    assert.deepEqual(missingRequired, []);

    const workflowsOps = operations.filter((o) => o.repo === "padgett-andrew/workflows");
    const weatherOps = operations.filter((o) => o.repo === "padgett-andrew/weather");

    assert.deepEqual(workflowsOps.map((o) => `${o.kind}:${o.key}`).sort(), [
      "secret:GEMINI_API_KEY",
      "secret:PORTFOLIO_AUDIT_TOKEN",
      "secret:PORTFOLIO_AUTOMATION_TOKEN",
      "variable:PORTFOLIO_PROJECT_NUMBER",
    ]);
    assert.deepEqual(weatherOps.map((o) => `${o.kind}:${o.key}`).sort(), [
      "secret:AGENT_GH_TOKEN",
      "secret:GEMINI_API_KEY",
      "secret:PORTFOLIO_AUTOMATION_TOKEN",
      "variable:CLOUDFLARE_ACCOUNT_ID",
      "variable:PORTFOLIO_PROJECT_NUMBER",
    ]);

    // Never sync PORTFOLIO_AUDIT_TOKEN to consumer repos or CLOUDFLARE_ACCOUNT_ID to non-CF repos
    assert.equal(
      operations.some(
        (o) => o.key === "PORTFOLIO_AUDIT_TOKEN" && o.repo !== "padgett-andrew/workflows"
      ),
      false
    );
    assert.equal(
      operations.some(
        (o) =>
          o.key === "CLOUDFLARE_ACCOUNT_ID" &&
          (o.kind !== "variable" || o.repo === "padgett-andrew/decision-lab")
      ),
      false
    );
  });

  it("syncs CLOUDFLARE_API_TOKEN strictly to Cloudflare (-cf) repos when present", () => {
    const manifest = loadPortfolioManifest();
    const expectedCfRepos = manifest.repos
      .filter((r) => String(r.stack ?? "").endsWith("-cf"))
      .map((r) => `secret:${manifest.owner}/${r.name}`)
      .sort();
    assert.ok(expectedCfRepos.length > 0);

    const { operations } = planPortfolioSync({
      manifest,
      dopplerSecrets: {
        ...MOCK_DOPPLER_SECRETS,
        CLOUDFLARE_API_TOKEN: "cf_deploy_tok",
      },
      keyFilter: "CLOUDFLARE_API_TOKEN",
    });

    assert.deepEqual(operations.map((o) => `${o.kind}:${o.repo}`).sort(), expectedCfRepos);

    const synthetic = planPortfolioSync({
      manifest: {
        owner: "example-org",
        repos: [
          { name: "demo-site", stack: "astro-cf" },
          { name: "demo-app", stack: "solid-cf" },
          { name: "demo-python", stack: "python-uv" },
          { name: "demo-ops", stack: "ops" },
        ],
      },
      dopplerSecrets: {
        ...MOCK_DOPPLER_SECRETS,
        CLOUDFLARE_API_TOKEN: "cf_deploy_tok",
      },
      keyFilter: "CLOUDFLARE_API_TOKEN",
    });
    assert.deepEqual(synthetic.operations.map((o) => `${o.kind}:${o.repo}`).sort(), [
      "secret:example-org/demo-app",
      "secret:example-org/demo-site",
    ]);
  });

  it("includes optional provider keys when set and supports --repo and --key filters", () => {
    const manifest = loadPortfolioManifest();
    const { operations } = planPortfolioSync({
      manifest,
      dopplerSecrets: {
        ...MOCK_DOPPLER_SECRETS,
        ANTHROPIC_API_KEY: "sk-ant-test",
      },
      repoFilter: "weather",
      keyFilter: "anthropic_api_key",
    });

    assert.equal(operations.length, 1);
    assert.deepEqual(operations[0], {
      repo: "padgett-andrew/weather",
      kind: "secret",
      key: "ANTHROPIC_API_KEY",
      value: "sk-ant-test",
    });
  });

  it("pipes secret values via stdin (never argv) and skips mutations in dry-run", () => {
    const calls = [];
    const runGh = (args, opts) => calls.push({ args, input: opts?.input });
    const ops = [
      {
        repo: "padgett-andrew/weather",
        kind: "secret",
        key: "GEMINI_API_KEY",
        value: "sec-val",
      },
      {
        repo: "padgett-andrew/weather",
        kind: "variable",
        key: "PORTFOLIO_PROJECT_NUMBER",
        value: "2",
      },
    ];

    const dry = executeSyncPlan({
      operations: ops,
      dryRun: true,
      runGh,
      isGitHubActions: false,
    });
    assert.equal(calls.length, 0);
    assert.equal(dry[0].status, "dry-run");

    const applied = executeSyncPlan({
      operations: ops,
      dryRun: false,
      runGh,
      isGitHubActions: false,
    });
    assert.equal(applied[0].status, "synced");
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].args, [
      "secret",
      "set",
      "GEMINI_API_KEY",
      "--repo",
      "padgett-andrew/weather",
    ]);
    assert.equal(calls[0].input, "sec-val");
    assert.equal(calls[0].args.includes("sec-val"), false);
    assert.deepEqual(calls[1].args, [
      "variable",
      "set",
      "PORTFOLIO_PROJECT_NUMBER",
      "--body",
      "2",
      "--repo",
      "padgett-andrew/weather",
    ]);

    const md = formatSummaryMarkdown(applied);
    assert.ok(md.includes("padgett-andrew/weather"));
    assert.equal(md.includes("sec-val"), false);
  });

  it("uses implicit config download URL for Doppler Service Tokens", async () => {
    let seenUrl = "";
    const data = await fetchDopplerSecrets({
      token: "dp.st.prd.test123",
      fetchImpl: async (url) => {
        seenUrl = url;
        return {
          ok: true,
          status: 200,
          json: async () => MOCK_DOPPLER_SECRETS,
        };
      },
    });
    assert.equal(seenUrl, "https://api.doppler.com/v3/configs/config/secrets/download?format=json");
    assert.equal(data.PORTFOLIO_PROJECT_NUMBER, "2");
  });

  it("parses CLI flags cleanly", () => {
    const parsed = parseArgs(["--dry-run", "--repo", "weather", "--key", "gemini_api_key"]);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.repo, "weather");
    assert.equal(parsed.key, "GEMINI_API_KEY");
  });

  it("sync-secrets.yml passes workflow standards checks", () => {
    const result = checkWorkflows(REPO_ROOT, {
      workflows: { dir: ".github/workflows", requireShaPin: true },
    });
    const syncIssues = result.issues.filter((i) => i.file.includes("sync-secrets.yml"));
    assert.deepEqual(syncIssues, []);
  });
});
