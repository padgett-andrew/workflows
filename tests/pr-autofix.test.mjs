import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildAutofixPrompt,
  countAutofixAttempts,
  evaluateAutofixGate,
  formatAutofixComment,
  isEligibleAutofixBranch,
} from "../scripts/pr-autofix.mjs";
import { checkWorkflows } from "../src/check/index.mjs";

const REPO_ROOT = path.resolve(".");

describe("pr-autofix.mjs — eligibility, retry cap & comment formatting", () => {
  it("accepts agent/*, chore/fleet-bump-*, and labeled PRs while rejecting normal branches", () => {
    assert.equal(isEligibleAutofixBranch("agent/issue-33-tablet"), true);
    assert.equal(isEligibleAutofixBranch("chore/fleet-bump-standards-v2.4.0"), true);
    assert.equal(isEligibleAutofixBranch("feat/custom", [{ name: "autofix" }]), true);
    assert.equal(isEligibleAutofixBranch("feat/human-work", []), false);
  });

  it("counts prior autofix attempt markers accurately and enforces max-attempts cap", () => {
    const comments = [
      { body: "hello" },
      { body: "<!-- agent-autofix:attempt=1 -->\nfirst try" },
      { body: "<!-- agent-autofix:attempt=2 -->\nsecond try" },
    ];
    assert.equal(countAutofixAttempts(comments), 2);

    const blocked = evaluateAutofixGate({
      isFork: false,
      prState: "OPEN",
      headRef: "agent/issue-12",
      comments,
      maxAttempts: 2,
    });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, "max_attempts_reached");

    const forced = evaluateAutofixGate({
      isFork: false,
      prState: "OPEN",
      headRef: "feat/human-work",
      comments,
      maxAttempts: 2,
      force: true,
    });
    assert.equal(forced.allowed, true);
    assert.equal(forced.attempt, 3);
  });

  it("always rejects fork PRs even when force is true", () => {
    const forkGate = evaluateAutofixGate({
      isFork: true,
      prState: "OPEN",
      headRef: "agent/issue-1",
      force: true,
    });
    assert.equal(forkGate.allowed, false);
    assert.equal(forkGate.reason, "fork_pr_rejected");
  });

  it("builds bounded repair prompts and attempt-marked PR comments", () => {
    const prompt = buildAutofixPrompt({
      repoName: "padgett-andrew/demo-app",
      prNumber: 18,
      prTitle: "chore(fleet): bump design",
      headRef: "chore/fleet-bump-design-v1.7.0",
      failedRunId: "5145",
      failedLogs: "TS2345: missing count",
      verifyCommand: "make verify",
    });
    assert.match(prompt, /TS2345: missing count/);
    assert.match(prompt, /Do NOT modify `\.github\/workflows\/\*\*`/);

    const comment = formatAutofixComment({
      attempt: 1,
      maxAttempts: 2,
      status: "fixed",
      provider: "gemini",
      commitSha: "abcdef123456",
      changedFiles: ["src/Chart.tsx"],
    });
    assert.match(comment, /<!-- agent-autofix:attempt=1 -->/);
    assert.match(comment, /`src\/Chart\.tsx`/);
  });

  it("passes checkWorkflows on pr-autofix.yml with distinct core concurrency group", () => {
    const result = checkWorkflows(REPO_ROOT, {});
    assert.deepEqual(result.issues, []);
    const yml = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/pr-autofix.yml"), "utf8");
    assert.match(yml, /pr-autofix-core-/);
    assert.match(yml, /run-headless-agent\.mjs/);
  });
});
