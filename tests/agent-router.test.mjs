import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildTriageOrSpecPrompt,
  extractAgentText,
  isStructuredAgentTask,
  parseSlashCommand,
  parseTriageVerdict,
  routeGitHubEvent,
  runReadonlyAgent,
} from "../scripts/agent-router.mjs";
import { checkWorkflows } from "../src/check/index.mjs";

const REPO_ROOT = path.resolve(".");

describe("agent-router.mjs — intent routing, slash commands & auto-triage", () => {
  it("parses /solve, /spec, and /fix slash commands with optional provider and --automerge", () => {
    assert.deepEqual(parseSlashCommand("/solve"), {
      command: "solve",
      provider: "auto",
      allowAutomerge: false,
    });
    assert.deepEqual(parseSlashCommand("looks good\n/solve gemini --automerge\n"), {
      command: "solve",
      provider: "gemini",
      allowAutomerge: true,
    });
    assert.deepEqual(parseSlashCommand("/spec claude"), {
      command: "spec",
      provider: "claude",
      allowAutomerge: false,
    });
    assert.deepEqual(parseSlashCommand("/fix codex"), {
      command: "fix",
      provider: "codex",
      allowAutomerge: false,
    });
    assert.equal(parseSlashCommand("just a regular comment"), null);
  });

  it("blocks unauthorized actors on all events", () => {
    const decision = routeGitHubEvent({
      eventName: "issue_comment",
      eventAction: "created",
      actor: "random-external-user",
      allowedActors: "padgett-andrew",
      issueNumber: 12,
      commentBody: "/solve",
    });
    assert.equal(decision.action, "noop");
    assert.equal(decision.reason, "unauthorized_actor");
  });

  it("auto-solves structured agent-created issues and auto-triages bare owner issues", () => {
    const structured = "## Goal & User Outcome\nFix chart\n## Acceptance Criteria\n- [ ] Works";
    assert.equal(isStructuredAgentTask(structured), true);
    const solveDecision = routeGitHubEvent({
      eventName: "issues",
      eventAction: "opened",
      actor: "padgett-andrew",
      issueNumber: 42,
      issueTitle: "Fix chart axis",
      issueBody: structured,
    });
    assert.equal(solveDecision.action, "solve");
    assert.equal(solveDecision.reason, "structured_agent_task");

    const bareDecision = routeGitHubEvent({
      eventName: "issues",
      eventAction: "opened",
      actor: "padgett-andrew",
      issueNumber: 43,
      issueTitle: "Add couples monthly review",
      issueBody: "Would love a 10-minute monthly money date flow.",
    });
    assert.equal(bareDecision.action, "triage");
    assert.equal(bareDecision.reason, "bare_issue_auto_triage");

    const renovateDashboard = routeGitHubEvent({
      eventName: "issues",
      eventAction: "opened",
      actor: "padgett-andrew",
      issueNumber: 2,
      issueTitle: "Dependency Dashboard",
      issueBody: "Renovate summary",
    });
    assert.equal(renovateDashboard.action, "noop");
  });

  it("routes /fix strictly on PR comments and /solve strictly on issue comments", () => {
    const prFix = routeGitHubEvent({
      eventName: "issue_comment",
      eventAction: "created",
      actor: "padgett-andrew",
      issueNumber: 18,
      isPullRequestComment: true,
      commentBody: "/fix gemini",
    });
    assert.equal(prFix.action, "fix");
    assert.equal(prFix.provider, "gemini");

    const issueFix = routeGitHubEvent({
      eventName: "issue_comment",
      eventAction: "created",
      actor: "padgett-andrew",
      issueNumber: 18,
      isPullRequestComment: false,
      commentBody: "/fix",
    });
    assert.equal(issueFix.action, "noop");
    assert.equal(issueFix.reason, "fix_requires_pr");
  });

  it("parses JSON CLI responses and triage verdicts cleanly in offline runReadonlyAgent", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "router-test-"));
    try {
      fs.writeFileSync(path.join(tmp, "AGENTS.md"), "# AGENTS\nKeep it small.\n", "utf8");
      assert.equal(
        extractAgentText('{"response":"VERDICT: READY\\nAll clear."}'),
        "VERDICT: READY\nAll clear."
      );
      assert.deepEqual(parseTriageVerdict("VERDICT: READY\nIn scope: src/a.ts"), {
        verdict: "READY",
        body: "In scope: src/a.ts",
      });
      assert.equal(parseTriageVerdict("Missing verdict header").verdict, "NEEDS_SPEC");

      const prompt = buildTriageOrSpecPrompt({
        mode: "spec",
        repoName: "padgett-andrew/weather",
        issueNumber: 7,
        issueTitle: "Radar cache",
      });
      assert.match(prompt, /Reply \/solve/);

      const result = runReadonlyAgent({
        mode: "triage",
        repoDir: tmp,
        repoName: "padgett-andrew/weather",
        issueNumber: 7,
        issueTitle: "Fix typo",
        issueBody: "Fix header typo",
        env: { GEMINI_API_KEY: "test-key" },
        ensureInstalled: () => "/fake/bin",
        runCommand: () => JSON.stringify({ response: "VERDICT: READY\nClear 1-file fix." }),
      });
      assert.equal(result.ok, true);
      assert.equal(result.provider, "gemini");
      assert.equal(result.verdict, "READY");
      assert.match(result.commentBody, /Ready to Execute/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("passes checkWorkflows on agent-router.yml with zero issues", () => {
    const result = checkWorkflows(REPO_ROOT, {});
    assert.deepEqual(result.issues, []);
    const yml = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/agent-router.yml"), "utf8");
    assert.match(yml, /agent-router-core-/);
    assert.match(yml, /padgett-andrew\/workflows\/\.github\/workflows\/agent-solve\.yml@v2/);
    assert.match(yml, /padgett-andrew\/workflows\/\.github\/workflows\/pr-autofix\.yml@v2/);
  });
});
