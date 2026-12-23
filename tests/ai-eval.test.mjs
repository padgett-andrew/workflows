import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { checkWorkflows } from "../src/check/index.mjs";

const REPO_ROOT = path.resolve(".");
const AI_EVAL_PATH = path.join(REPO_ROOT, ".github/workflows/ai-eval.yml");
const SKILL_PATH = path.join(REPO_ROOT, "skills/spec-to-slice/SKILL.md");
const TEMPLATES_DIR = path.join(REPO_ROOT, "templates/github");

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

function parseFrontmatter(markdown) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(markdown);
  assert.ok(match, "Expected valid YAML frontmatter delimited by ---");
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const m = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(trimmed);
    if (m) fields[m[1]] = m[2].trim();
  }
  return fields;
}

describe("Unified AI Eval reusable workflow (.github/workflows/ai-eval.yml)", () => {
  const yaml = fs.readFileSync(AI_EVAL_PATH, "utf8");

  it("passes checkWorkflows in isolation with zero errors", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-eval-wf-"));
    try {
      const wfDir = path.join(tmpDir, ".github/workflows");
      fs.mkdirSync(wfDir, { recursive: true });
      fs.copyFileSync(AI_EVAL_PATH, path.join(wfDir, "ai-eval.yml"));

      const result = checkWorkflows(tmpDir, {});
      assert.equal(result.checkedCount, 1);
      assert.deepEqual(
        result.issues,
        [],
        `Expected zero workflow issues for ai-eval.yml, found: ${JSON.stringify(result.issues, null, 2)}`
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("declares all required workflow_call inputs, optional secrets, permissions, timeout, and concurrency", () => {
    const inputs = extractWorkflowCallSection(yaml, "inputs");
    assert.deepEqual(inputs, [
      "eval-command",
      "install-command",
      "issue-title",
      "mode",
      "node-version-file",
      "open-issue-on-fail",
      "stack",
      "timeout-minutes",
      "working-directory",
    ]);

    const secrets = extractWorkflowCallSection(yaml, "secrets");
    assert.deepEqual(secrets, ["ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY"]);

    assert.match(yaml, /mode:[\s\S]*?default:\s*"offline"/);
    assert.match(yaml, /eval-command:[\s\S]*?default:\s*"npm run eval:ai"/);
    assert.match(yaml, /stack:[\s\S]*?default:\s*"node"/);
    assert.match(yaml, /working-directory:[\s\S]*?default:\s*"\."/);
    assert.match(yaml, /install-command:[\s\S]*?default:\s*"npm ci"/);
    assert.match(yaml, /node-version-file:[\s\S]*?default:\s*"\.node-version"/);
    assert.match(yaml, /open-issue-on-fail:[\s\S]*?default:\s*false/);
    assert.match(yaml, /issue-title:[\s\S]*?default:\s*"AI Eval Canary Regression"/);
    assert.match(yaml, /timeout-minutes:[\s\S]*?default:\s*15/);

    assert.match(yaml, /^permissions:\s*\n\s+contents:\s*read\s*\n\s+issues:\s*write/m);
    assert.match(yaml, /^\s*concurrency:\s*$/m);
    assert.match(yaml, /timeout-minutes:\s*\$\{\{\s*inputs\.timeout-minutes\s*\}\}/);
  });

  it("pins all third-party actions to 40-char SHAs with version comments and avoids tabs or secrets in if", () => {
    assert.equal(yaml.includes("\t"), false, "ai-eval.yml must not contain hard tabs");
    assert.equal(yaml.includes("Date.now()"), false, "ai-eval.yml must not use Date.now()");
    assert.equal(
      /^\s*(?:-\s+)?if:.*\bsecrets\./m.test(yaml),
      false,
      "ai-eval.yml must never reference secrets.* inside if:"
    );

    for (const pinnedAction of [
      "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
      "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0",
      "actions/setup-go@d8cbb8045d7f43706b9177cceb36c1f91a6644d5 # v7.1.0",
      "astral-sh/setup-uv@36300bab3f61b84e19f32b6bd26b7897f3c7e951 # v10.4.2",
    ]) {
      assert.ok(yaml.includes(pinnedAction), `Missing pinned action: ${pinnedAction}`);
    }
  });

  it("supports offline execution, graceful live-canary key skip, step summary, and sticky issue lifecycle", () => {
    assert.match(yaml, /AI_EVAL_MODE:\s*\$\{\{\s*inputs\.mode\s*\}\}/);
    assert.ok(yaml.includes("::notice::"));
    assert.ok(yaml.includes('"$GITHUB_STEP_SUMMARY"'));
    assert.ok(yaml.includes("gh issue list"));
    assert.ok(yaml.includes("gh issue edit"));
    assert.ok(yaml.includes("gh issue create"));
    assert.ok(yaml.includes("gh issue close"));
  });
});

describe("PM spec-to-slice skill (skills/spec-to-slice/SKILL.md)", () => {
  const skill = fs.readFileSync(SKILL_PATH, "utf8");

  it("declares valid YAML frontmatter with name and description", () => {
    const fm = parseFrontmatter(skill);
    assert.equal(fm.name, "spec-to-slice");
    assert.ok(fm.description && fm.description.length > 20, "description must be non-empty");
  });

  it("documents all 5 portfolio PM workflow steps and required guardrails", () => {
    for (const heading of [
      "## Step 1: Ground & Challenge",
      "## Step 2: Executable Acceptance Criteria First",
      "## Step 3: Conflict-Free Vertical Slicing",
      "## Step 4: Emit Agent-Ready GitHub Issues",
      "## Step 5: Optional 2-Variant UX Spike",
    ]) {
      assert.ok(skill.includes(heading), `Missing skill section: ${heading}`);
    }

    for (const expected of [
      "AGENTS.md",
      "ARCHITECTURE.md",
      "DESIGN.md",
      "docs/financial-psychology.md",
      "docs/health-psychology.md",
      "End-User Value Test",
      "Zero-AI-by-Default",
      "Playwright",
      "schema*.ts",
      "drizzle/meta/_journal.json",
      "wrangler.jsonc",
      "package.json",
      "openapi.json",
      "gh issue create",
      "Out of scope (do not modify):",
      "agent-prompt-builder.mjs",
      "Automerge Eligibility",
      "Ready for Agent",
      "browser-verify.yml",
    ]) {
      assert.ok(skill.includes(expected), `Expected skill to reference: ${expected}`);
    }
  });
});

describe("Canonical GitHub issue & PR templates (templates/github/)", () => {
  it("provides agent_task.md with all required sections and sensitive-path automerge guardrails", () => {
    const file = path.join(TEMPLATES_DIR, "ISSUE_TEMPLATE/agent_task.md");
    assert.ok(fs.existsSync(file), "Missing templates/github/ISSUE_TEMPLATE/agent_task.md");
    const content = fs.readFileSync(file, "utf8");
    const fm = parseFrontmatter(content);
    assert.equal(fm.name, "Agent Task");

    for (const required of [
      "## Goal & User Outcome",
      "## Behavioral Acceptance Criteria / Evals",
      "## Scope & File Boundaries",
      "**In scope:**",
      "**Out of scope (do not modify):**",
      "## Verification",
      "## Automerge Eligibility",
      "schema",
      "auth",
      "billing",
      "wrangler",
      "workflows",
    ]) {
      assert.ok(content.includes(required), `agent_task.md missing: ${required}`);
    }
  });

  it("provides product_spec.md with all 1-page PM decision brief sections", () => {
    const file = path.join(TEMPLATES_DIR, "ISSUE_TEMPLATE/product_spec.md");
    assert.ok(fs.existsSync(file), "Missing templates/github/ISSUE_TEMPLATE/product_spec.md");
    const content = fs.readFileSync(file, "utf8");
    const fm = parseFrontmatter(content);
    assert.equal(fm.name, "Product Spec");

    for (const required of [
      "## Problem & User Outcome",
      "## Non-Goals",
      "## Domain & Psychology Constraints",
      "## AI Restraint Check",
      "## Executable Evals / Acceptance Criteria",
      "## Vertical Slice Plan",
    ]) {
      assert.ok(content.includes(required), `product_spec.md missing: ${required}`);
    }
  });

  it("provides PULL_REQUEST_TEMPLATE.md with all portfolio PR review packet sections", () => {
    const file = path.join(TEMPLATES_DIR, "PULL_REQUEST_TEMPLATE.md");
    assert.ok(fs.existsSync(file), "Missing templates/github/PULL_REQUEST_TEMPLATE.md");
    const content = fs.readFileSync(file, "utf8");

    for (const required of [
      "## Summary",
      "Closes #",
      "## Verification",
      "## Risk & Boundary Check",
      "## Preview & Screenshots",
    ]) {
      assert.ok(content.includes(required), `PULL_REQUEST_TEMPLATE.md missing: ${required}`);
    }
  });
});
