import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  assertReadonlyArgs,
  buildTriageOrSpecPrompt,
  extractAgentText,
  isStructuredAgentTask,
  parseSlashCommand,
  parseTriageVerdict,
  routeGitHubEvent,
  runReadonlyAgent,
} from "../scripts/agent-router.mjs";
import { buildProviderCommand } from "../scripts/run-headless-agent.mjs";
import { checkWorkflows } from "../src/check/index.mjs";

const REPO_ROOT = path.resolve(".");

function initTempGitRepo(prefix = "router-git-") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const git = (...args) =>
    execFileSync("git", args, { cwd: tmp, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  git("config", "user.name", "Test Bot");
  git("config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(tmp, "AGENTS.md"), "# AGENTS\nKeep it small.\n", "utf8");
  git("add", "-A");
  git("commit", "-m", "init");
  return tmp;
}

describe("agent-router.mjs — intent routing, slash commands & read-only triage", () => {
  it("parses /solve and /spec slash commands and ignores retired /fix", () => {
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
    assert.equal(parseSlashCommand("/fix codex"), null);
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
      issueTitle: "Add monthly review",
      issueBody: "Would love a concise monthly review flow.",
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

  it("ignores PR comments and retired /fix commands cleanly", () => {
    const prSolve = routeGitHubEvent({
      eventName: "issue_comment",
      eventAction: "created",
      actor: "padgett-andrew",
      issueNumber: 18,
      isPullRequestComment: true,
      commentBody: "/solve",
    });
    assert.equal(prSolve.action, "noop");
    assert.equal(prSolve.reason, "issue_command_on_pr");

    const prFix = routeGitHubEvent({
      eventName: "issue_comment",
      eventAction: "created",
      actor: "padgett-andrew",
      issueNumber: 18,
      isPullRequestComment: true,
      commentBody: "/fix gemini",
    });
    assert.equal(prFix.action, "noop");
    assert.equal(prFix.reason, "no_slash_command");
  });

  it("enforces true read-only CLI flags across claude, codex, and gemini (never --yolo/--full-auto/acceptEdits)", () => {
    const claude = buildProviderCommand("claude", { prompt: "triage", readOnly: true });
    assert.ok(claude.args.includes("--permission-mode"));
    assert.ok(claude.args.includes("plan"));
    assert.ok(claude.args.includes("--allowedTools"));
    assert.equal(claude.args.includes("acceptEdits"), false);

    const codex = buildProviderCommand("codex", { prompt: "triage", readOnly: true });
    assert.deepEqual(codex.args, ["exec", "--sandbox", "read-only", "triage"]);
    assert.equal(codex.args.includes("--full-auto"), false);

    const gemini = buildProviderCommand("gemini", { prompt: "triage", readOnly: true });
    assert.ok(gemini.args.includes("--approval-mode"));
    assert.ok(gemini.args.includes("plan"));
    assert.equal(gemini.args.includes("--yolo"), false);
    assert.equal(gemini.args.includes("--skip-trust"), false);

    assert.throws(() => assertReadonlyArgs(["-p", "hi", "--yolo"]), /Refusing unsafe/);
    assert.throws(() => assertReadonlyArgs(["exec", "--full-auto", "hi"]), /Refusing unsafe/);
    assert.throws(
      () => assertReadonlyArgs(["--permission-mode", "acceptEdits"]),
      /Refusing unsafe/
    );
  });

  it("verifies clean git worktree after read-only triage and fails closed if any file changes", () => {
    const tmp = initTempGitRepo();
    try {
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

      const invokedArgs = [];
      const result = runReadonlyAgent({
        mode: "triage",
        repoDir: tmp,
        repoName: "padgett-andrew/weather",
        issueNumber: 7,
        issueTitle: "Fix typo",
        issueBody: "Fix header typo",
        env: { GEMINI_API_KEY: "test-key" },
        ensureInstalled: () => "/fake/bin",
        runCommand: (cmd, args, opts) => {
          if (cmd === "git") return execFileSync(cmd, args, { ...opts, encoding: "utf8" });
          invokedArgs.push(...args);
          return JSON.stringify({ response: "VERDICT: READY\nClear 1-file fix." });
        },
      });
      assert.equal(result.ok, true);
      assert.equal(result.provider, "gemini");
      assert.equal(result.verdict, "READY");
      assert.match(result.commentBody, /Ready to Execute/);
      assert.equal(invokedArgs.includes("--yolo"), false);
      assert.ok(invokedArgs.includes("--approval-mode"));

      // Fail closed if a read-only run leaves a dirty working tree.
      assert.throws(
        () =>
          runReadonlyAgent({
            mode: "triage",
            repoDir: tmp,
            repoName: "padgett-andrew/weather",
            issueNumber: 8,
            issueTitle: "Sneaky edit",
            env: { ANTHROPIC_API_KEY: "test-key" },
            ensureInstalled: () => "/fake/bin",
            runCommand: (cmd, args, opts) => {
              if (cmd === "git") return execFileSync(cmd, args, { ...opts, encoding: "utf8" });
              fs.writeFileSync(path.join(tmp, "unintended.txt"), "oops\n", "utf8");
              return JSON.stringify({ result: "VERDICT: READY\nDone." });
            },
          }),
        /unexpectedly modified the working tree/
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("passes checkWorkflows on hardened agent-router.yml with no pr-autofix or project-sync references", () => {
    const result = checkWorkflows(REPO_ROOT, {});
    assert.deepEqual(result.issues, []);
    const yml = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/agent-router.yml"), "utf8");
    assert.match(yml, /agent-router-core-/);
    assert.match(yml, /padgett-andrew\/workflows\/\.github\/workflows\/agent-solve\.yml@v2/);
    assert.equal(yml.includes("pr-autofix.yml"), false);
    assert.equal(yml.includes("sync-project-status.mjs"), false);
    assert.match(yml, /path:\s*target-repo/);
    assert.match(yml, /REPO_DIR="\$PWD\/target-repo"/);
  });
});
