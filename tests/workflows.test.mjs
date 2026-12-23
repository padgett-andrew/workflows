import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { checkWorkflows } from "../src/check/index.mjs";

const REPO_ROOT = path.resolve(".");
const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github/workflows");
const ACTIONS_DIR = path.join(REPO_ROOT, ".github/actions");

function listYamlFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...listYamlFiles(full));
    else if (/\.ya?ml$/.test(entry.name)) results.push(full);
  }
  return results.sort();
}

function extractWorkflowCallSection(yamlText, sectionName) {
  const lines = yamlText.split(/\r?\n/);
  const keys = [];
  let inCall = false;
  let inSection = false;
  let sectionIndent = null;
  let keyIndent = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.match(/^ */)[0].length;

    if (!inCall) {
      if (/^workflow_call:\s*$/.test(trimmed)) inCall = true;
      continue;
    }
    if (indent === 0) break;

    if (!inSection) {
      if (trimmed === `${sectionName}:`) {
        inSection = true;
        sectionIndent = indent;
      }
      continue;
    }

    if (indent <= sectionIndent) {
      inSection = false;
      continue;
    }

    keyIndent ??= indent;
    if (indent === keyIndent) {
      const m = /^([a-zA-Z0-9_-]+):/.exec(trimmed);
      if (m) keys.push(m[1]);
    }
  }

  return keys.sort();
}

describe("GitHub Actions workflows & composite actions invariants", () => {
  const workflowFiles = listYamlFiles(WORKFLOWS_DIR);
  const actionFiles = listYamlFiles(ACTIONS_DIR);
  const allYaml = [...workflowFiles, ...actionFiles];

  it("includes every expected v2 reusable workflow and composite action, and removes dependabot.yml", () => {
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, ".github/dependabot.yml")),
      false,
      "Duplicate .github/dependabot.yml must not coexist with renovate.json"
    );

    const wfNames = workflowFiles.map((f) => path.basename(f));
    for (const expected of [
      "agent-router.yml",
      "agent-solve.yml",
      "ai-eval.yml",
      "browser-verify.yml",
      "cf-deploy.yml",
      "cf-preview.yml",
      "cf-verify.yml",
      "ci.yml",
      "docker-publish.yml",
      "go-verify.yml",
      "health-monitor.yml",
      "ops-verify.yml",
      "portfolio-audit.yml",
      "portfolio-health.yml",
      "portfolio-propagate.yml",
      "pr-autofix.yml",
      "project-sync.yml",
      "python-verify.yml",
    ]) {
      assert.ok(wfNames.includes(expected), `Missing workflow ${expected}`);
    }

    const actionNames = actionFiles.map((f) => path.basename(path.dirname(f)));
    for (const expected of [
      "actionlint-scan",
      "agent-solve-core",
      "browser-verify-core",
      "cf-preview-core",
      "check-sizes",
      "gitleaks-scan",
      "go-verify-core",
    ]) {
      assert.ok(actionNames.includes(expected), `Missing composite action ${expected}`);
    }
  });

  it("passes padgett-check --workflows (40-char SHA + # vX.Y.Z, permissions, timeouts, no injection)", () => {
    const result = checkWorkflows(REPO_ROOT, {});
    assert.deepEqual(
      result.issues,
      [],
      `Expected zero workflow issues, found: ${JSON.stringify(result.issues, null, 2)}`
    );
  });

  it("enforces hard-tab absence, no Date.now() delimiters, and concurrency on key workflows", () => {
    for (const file of allYaml) {
      const rel = path.relative(REPO_ROOT, file);
      const text = fs.readFileSync(file, "utf8");
      assert.equal(text.includes("\t"), false, `${rel} must not contain hard tabs`);
      assert.equal(
        text.includes("Date.now()"),
        false,
        `${rel} must use crypto.randomBytes instead of Date.now() for GITHUB_ENV delimiters`
      );
    }

    for (const name of [
      "agent-router.yml",
      "agent-solve.yml",
      "ai-eval.yml",
      "browser-verify.yml",
      "cf-deploy.yml",
      "cf-preview.yml",
      "cf-verify.yml",
      "ci.yml",
      "docker-publish.yml",
      "go-verify.yml",
      "ops-verify.yml",
      "portfolio-audit.yml",
      "portfolio-health.yml",
      "portfolio-propagate.yml",
      "pr-autofix.yml",
      "project-sync.yml",
      "python-verify.yml",
    ]) {
      const text = fs.readFileSync(path.join(WORKFLOWS_DIR, name), "utf8");
      assert.match(text, /^\s*concurrency:/m, `${name} must configure concurrency:`);
    }
  });

  it("keeps cf-preview.yml and browser-verify.yml DRY via composite actions and exposes preview-url", () => {
    const preview = fs.readFileSync(path.join(WORKFLOWS_DIR, "cf-preview.yml"), "utf8");
    assert.ok(preview.includes("padgett-andrew/workflows/.github/actions/cf-preview-core@v2"));
    assert.equal(preview.includes("npx --no-install wrangler"), false);
    assert.ok(preview.split(/\r?\n/).length < 150);
    assert.match(
      preview,
      /group: cf-preview-\$\{\{ github\.repository \}\}-\$\{\{ inputs\.working-directory \}\}-\$\{\{ inputs\.environment \}\}/
    );
    assert.match(
      preview,
      /value:\s*\$\{\{\s*jobs\.preview\.outputs\.preview-url\s*\|\|\s*jobs\.preview-env\.outputs\.preview-url\s*\}\}/
    );

    const previewCore = fs.readFileSync(
      path.join(ACTIONS_DIR, "cf-preview-core/action.yml"),
      "utf8"
    );
    assert.match(previewCore, /^outputs:\s*$/m);
    assert.match(previewCore, /value:\s*\$\{\{\s*steps\.upload\.outputs\.preview_url\s*\}\}/);

    const browserVerify = fs.readFileSync(path.join(WORKFLOWS_DIR, "browser-verify.yml"), "utf8");
    assert.ok(
      browserVerify.includes("padgett-andrew/workflows/.github/actions/browser-verify-core@v2")
    );
    const browserCore = fs.readFileSync(
      path.join(ACTIONS_DIR, "browser-verify-core/action.yml"),
      "utf8"
    );
    assert.ok(browserCore.includes("scripts/check-live-headers.mjs"));
    assert.ok(browserCore.includes("scripts/run-browser-audit.mjs"));
    assert.equal(browserCore.includes("init -y"), false);
    assert.match(browserCore, /printf '\{"private":true\}\\n' > "\$\{TOOLS_DIR\}\/package\.json"/);

    const checkSizes = fs.readFileSync(path.join(ACTIONS_DIR, "check-sizes/action.yml"), "utf8");
    assert.ok(checkSizes.includes("bin/padgett-check.mjs"));
  });

  it("hardens cf-deploy.yml, docker-publish.yml, go-verify.yml, ops-verify.yml, health-monitor.yml, portfolio-health.yml, and portfolio-audit.yml", () => {
    const deploy = fs.readFileSync(path.join(WORKFLOWS_DIR, "cf-deploy.yml"), "utf8");
    assert.ok(deploy.includes('crypto.randomBytes(16).toString("hex")'));
    assert.ok(deploy.includes("str.split(/\\r?\\n/)"));
    assert.ok(deploy.includes("--secrets-file"));
    assert.ok(deploy.includes("pre-deploy-command"));
    assert.ok(deploy.includes("DEPLOY_SECRETS_JSON"));
    assert.ok(deploy.includes("unset DEPLOY_SECRETS_JSON"));
    assert.ok(deploy.includes("DOPPLER_TOKEN"));
    assert.ok(deploy.includes("unset DOPPLER_TOKEN"));
    assert.ok(deploy.includes("doppler-exclude-keys:"));
    assert.ok(deploy.includes("AbortSignal.timeout(15000)"));
    assert.ok(deploy.includes("refusing to deploy to avoid clearing live Worker secrets"));
    assert.ok(deploy.includes("trap cleanup EXIT"));
    assert.ok(deploy.includes("sync-secrets:"));
    assert.ok(deploy.includes("wrangler-config:"));
    assert.match(
      deploy,
      /group: cf-deploy-\$\{\{ github\.repository \}\}-\$\{\{ inputs\.working-directory \}\}-\$\{\{ inputs\.environment \}\}/
    );

    const dockerPub = fs.readFileSync(path.join(WORKFLOWS_DIR, "docker-publish.yml"), "utf8");
    const qemuIdx = dockerPub.indexOf("docker/setup-qemu-action@");
    const buildxIdx = dockerPub.indexOf("docker/setup-buildx-action@");
    assert.ok(qemuIdx > 0 && qemuIdx < buildxIdx);
    assert.match(
      dockerPub,
      /if:\s*inputs\.attest-provenance && !github\.event\.repository\.private/
    );
    assert.match(dockerPub, /cache-from:\s*type=gha,scope=/);
    assert.match(dockerPub, /cache-to:\s*type=gha,mode=max,scope=/);
    assert.match(dockerPub, /META_TAGS:\s*\$\{\{\s*steps\.meta\.outputs\.tags\s*\}\}/);

    const goVerify = fs.readFileSync(path.join(WORKFLOWS_DIR, "go-verify.yml"), "utf8");
    assert.match(goVerify, /image:\s*postgres:17-alpine@sha256:[0-9a-f]{64}/);
    assert.equal(goVerify.includes("@localhost:5432"), false);
    assert.ok(goVerify.includes("@127.0.0.1:5432"));

    const opsVerify = fs.readFileSync(path.join(WORKFLOWS_DIR, "ops-verify.yml"), "utf8");
    assert.ok(opsVerify.includes("padgett-andrew/workflows/.github/actions/actionlint-scan@v2"));
    assert.equal(opsVerify.includes("(ba|da|k|z)?sh"), false);

    const actionlintScan = fs.readFileSync(
      path.join(ACTIONS_DIR, "actionlint-scan/action.yml"),
      "utf8"
    );
    assert.ok(actionlintScan.includes('"$ACTIONLINT_BIN" "${FILES[@]}"'));

    const healthMonitor = fs.readFileSync(path.join(WORKFLOWS_DIR, "health-monitor.yml"), "utf8");
    assert.ok(healthMonitor.includes("ALERT_WEBHOOK_URL"));
    assert.ok(healthMonitor.includes("ALERT_WEBHOOK_TOKEN"));
    assert.match(healthMonitor, /if:\s*failure\(\)/);

    const portfolioHealth = fs.readFileSync(
      path.join(WORKFLOWS_DIR, "portfolio-health.yml"),
      "utf8"
    );
    assert.equal(
      /https:\/\//.test(portfolioHealth),
      false,
      "portfolio-health.yml must drive endpoints from configs/portfolio.json rather than hardcoding URLs"
    );
    assert.ok(portfolioHealth.includes("--health-matrix configs/portfolio.json"));
    assert.ok(portfolioHealth.includes("ALERT_WEBHOOK_URL"));

    const portfolioAudit = fs.readFileSync(path.join(WORKFLOWS_DIR, "portfolio-audit.yml"), "utf8");
    assert.ok(portfolioAudit.includes("gh issue close"));
  });

  it("preserves backward-compatible v2 workflow_call input/secret/output contracts", () => {
    const expectedContracts = {
      "browser-verify.yml": {
        inputs: [
          "artifact-name",
          "axe-paths",
          "capture-screenshots",
          "check-headers",
          "install-command",
          "node-version",
          "playwright-command",
          "require-coop",
          "require-csp",
          "require-hsts",
          "require-permissions-policy",
          "screenshot-themes",
          "target-url",
          "timeout-minutes",
          "working-directory",
        ],
      },
      "cf-verify.yml": {
        inputs: [
          "build-command",
          "dry-run-command",
          "install-command",
          "lint-command",
          "node-version-file",
          "post-verify-command",
          "pre-verify-command",
          "run-env-guard",
          "run-gitleaks",
          "size-check-command",
          "test-command",
          "timeout-minutes",
          "typecheck-command",
          "verify-command",
          "working-directory",
        ],
      },
      "cf-preview.yml": {
        inputs: [
          "build-command",
          "build-env-json",
          "cloudflare-account-id",
          "comment-pr",
          "environment",
          "install-command",
          "node-version-file",
          "timeout-minutes",
          "working-directory",
          "wrangler-env",
        ],
        outputs: ["preview-url"],
        secrets: ["BUILD_SECRETS_JSON", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"],
      },
      "cf-deploy.yml": {
        inputs: [
          "auto-rollback",
          "build-command",
          "build-env-json",
          "cloudflare-account-id",
          "deploy-command",
          "doppler-exclude-keys",
          "environment",
          "environment-url",
          "install-command",
          "node-version-file",
          "pre-deploy-command",
          "smoke-expected-json-field",
          "smoke-expected-json-values",
          "smoke-follow-redirects",
          "smoke-url",
          "sync-secrets",
          "timeout-minutes",
          "working-directory",
          "wrangler-config",
          "wrangler-env",
        ],
        secrets: [
          "BUILD_SECRETS_JSON",
          "CLOUDFLARE_ACCOUNT_ID",
          "CLOUDFLARE_API_TOKEN",
          "DEPLOY_SECRETS_JSON",
          "DOPPLER_TOKEN",
          "PRE_DEPLOY_SECRETS_JSON",
        ],
      },
      "docker-publish.yml": {
        inputs: [
          "attest-provenance",
          "context",
          "dockerfile",
          "image-name",
          "platforms",
          "push-latest",
          "semver-tag",
          "setup-qemu",
          "timeout-minutes",
        ],
        outputs: ["digest", "sha-tag"],
      },
      "go-verify.yml": {
        inputs: [
          "build-command",
          "go-version-file",
          "golangci-lint-version",
          "openapi-drift-command",
          "post-verify-command",
          "postgres-db",
          "postgres-password",
          "postgres-user",
          "run-gitleaks",
          "run-golangci-lint",
          "size-check-command",
          "test-command",
          "timeout-minutes",
          "with-postgres",
          "working-directory",
        ],
      },
      "python-verify.yml": {
        inputs: [
          "post-verify-command",
          "python-version",
          "ruff-paths",
          "run-gitleaks",
          "run-import-linter",
          "run-ruff-format",
          "size-check-command",
          "sync-command",
          "test-command",
          "timeout-minutes",
          "working-directory",
        ],
      },
      "ops-verify.yml": {
        inputs: [
          "compose-dir",
          "custom-verify-command",
          "run-actionlint",
          "run-gitleaks",
          "run-shellcheck",
          "run-shfmt",
          "shell-paths",
          "timeout-minutes",
        ],
      },
      "health-monitor.yml": {
        inputs: [
          "expected-json-field",
          "expected-json-values",
          "follow-redirects",
          "service-name",
          "timeout-minutes",
          "url",
        ],
        secrets: ["ALERT_WEBHOOK_TOKEN", "ALERT_WEBHOOK_URL"],
      },
    };

    for (const [wfFile, contract] of Object.entries(expectedContracts)) {
      const yamlText = fs.readFileSync(path.join(WORKFLOWS_DIR, wfFile), "utf8");
      for (const [section, expectedKeys] of Object.entries(contract)) {
        const actualKeys = extractWorkflowCallSection(yamlText, section);
        for (const key of expectedKeys) {
          assert.ok(
            actualKeys.includes(key),
            `${wfFile} workflow_call.${section} is missing backward-compatible key "${key}"`
          );
        }
      }
    }
  });
});
