#!/usr/bin/env node
/**
 * Guard, prompt builder, and attempt tracker for autonomous PR CI self-healing.
 * Keeps autofix bounded (max-attempts), same-repo only, and protected-path safe.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { tailLines } from "./agent-prompt-builder.mjs";

const AUTOFIX_MARKER_RE = /<!--\s*agent-autofix:attempt=(\d+)\s*-->/g;
const ELIGIBLE_PREFIXES = ["agent/", "chore/fleet-bump-"];
const ELIGIBLE_LABELS = new Set(["agent-pr", "drift", "autofix"]);

export function isEligibleAutofixBranch(headRef, labels = []) {
  const ref = String(headRef ?? "");
  if (ELIGIBLE_PREFIXES.some((prefix) => ref.startsWith(prefix))) return true;
  const names = (Array.isArray(labels) ? labels : []).map((l) =>
    typeof l === "string" ? l.toLowerCase() : String(l?.name ?? "").toLowerCase()
  );
  return names.some((n) => ELIGIBLE_LABELS.has(n));
}

export function countAutofixAttempts(comments = []) {
  let maxAttempt = 0;
  for (const comment of Array.isArray(comments) ? comments : []) {
    const body = typeof comment === "string" ? comment : String(comment?.body ?? "");
    AUTOFIX_MARKER_RE.lastIndex = 0;
    for (const match of body.matchAll(AUTOFIX_MARKER_RE)) {
      const n = Number.parseInt(match[1], 10);
      if (Number.isFinite(n) && n > maxAttempt) maxAttempt = n;
    }
  }
  return maxAttempt;
}

export function evaluateAutofixGate({
  isFork = false,
  prState = "OPEN",
  headRef = "",
  labels = [],
  comments = [],
  maxAttempts = 2,
  force = false,
} = {}) {
  if (isFork) return { allowed: false, attempt: 0, reason: "fork_pr_rejected" };
  if (String(prState).toUpperCase() !== "OPEN") {
    return { allowed: false, attempt: 0, reason: "pr_not_open" };
  }
  if (!force && !isEligibleAutofixBranch(headRef, labels)) {
    return { allowed: false, attempt: 0, reason: "ineligible_branch" };
  }
  const previous = countAutofixAttempts(comments);
  const nextAttempt = previous + 1;
  const limit = Math.max(1, Number(maxAttempts) || 2);
  if (!force && nextAttempt > limit) {
    return { allowed: false, attempt: previous, reason: "max_attempts_reached" };
  }
  return { allowed: true, attempt: nextAttempt, reason: force ? "forced_slash_fix" : "eligible" };
}

export function buildAutofixPrompt({
  repoName = "",
  prNumber = 0,
  prTitle = "",
  headRef = "",
  failedRunId = "",
  failedLogs = "",
  reviewFeedback = "",
  verifyCommand = "npm run verify",
  agentsMd = "",
} = {}) {
  const parts = [
    `Fix the failing CI check(s) on PR #${prNumber} (${prTitle}) on branch \`${headRef}\` in ${repoName}.`,
    "Stay strictly scoped to fixing the failing checks or requested review feedback. Do NOT modify `.github/workflows/**` or `.githooks/**`.",
    `Ensure \`${verifyCommand}\` passes cleanly before finishing.`,
  ];

  if (failedLogs) {
    parts.push(
      "",
      `## Failed CI Logs${failedRunId ? ` (run ${failedRunId})` : ""}`,
      "```",
      tailLines(failedLogs, 140),
      "```"
    );
  }
  if (reviewFeedback) {
    parts.push("", "## Recent PR Feedback", tailLines(reviewFeedback, 60));
  }
  if (agentsMd) {
    parts.push("", "## Repository AGENTS.md (excerpt)", agentsMd.slice(0, 3000));
  }
  return parts.join("\n");
}

export function formatAutofixComment({
  attempt = 1,
  maxAttempts = 2,
  status = "fixed",
  provider = "auto",
  failedRunId = "",
  commitSha = "",
  changedFiles = [],
  detail = "",
} = {}) {
  const marker = `<!-- agent-autofix:attempt=${attempt} -->`;
  const runNote = failedRunId ? ` (run \`${failedRunId}\`)` : "";
  if (status === "fixed") {
    const files = changedFiles.slice(0, 15).map((f) => `- \`${f}\``);
    return [
      marker,
      `### Autonomous CI Autofix — Attempt ${attempt}/${maxAttempts} (Passed)`,
      `- **Provider:** \`${provider}\`${runNote}`,
      commitSha ? `- **Commit:** \`${commitSha.slice(0, 10)}\`` : "",
      files.length > 0 ? "- **Changed files:**" : "",
      ...files,
      "",
      "Local verification passed and the fix has been pushed to re-run CI.",
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    marker,
    `### Autonomous CI Autofix — Attempt ${attempt}/${maxAttempts} (${status})`,
    `- **Provider:** \`${provider}\`${runNote}`,
    detail ? `\n\`\`\`\n${tailLines(detail, 50)}\n\`\`\`` : "",
    attempt >= maxAttempts
      ? "\nAutofix retry budget exhausted; labeled `agent-blocked` for human review."
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function readOptional(filePath) {
  return filePath && fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
}

function runCheckCli(env) {
  const pr = JSON.parse(fs.readFileSync(env.PR_JSON_FILE, "utf8"));
  const gate = evaluateAutofixGate({
    isFork: Boolean(pr.isCrossRepository),
    prState: pr.state,
    headRef: pr.headRefName,
    labels: pr.labels ?? [],
    comments: pr.comments ?? [],
    maxAttempts: Number(env.MAX_ATTEMPTS || 2),
    force: env.FORCE_AUTOFIX === "true",
  });
  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      env.GITHUB_OUTPUT,
      `allowed=${gate.allowed}\nattempt=${gate.attempt}\nreason=${gate.reason}\n`
    );
  }
  process.stdout.write(`${JSON.stringify(gate)}\n`);
}

function runPromptCli(env) {
  const repoDir = env.REPO_DIR || process.cwd();
  const prompt = buildAutofixPrompt({
    repoName: env.TARGET_REPO || "",
    prNumber: Number(env.PR_NUMBER || 0),
    prTitle: env.PR_TITLE || "",
    headRef: env.HEAD_REF || "",
    failedRunId: env.FAILED_RUN_ID || "",
    failedLogs: readOptional(env.FAILED_LOGS_FILE),
    reviewFeedback: readOptional(env.REVIEW_FEEDBACK_FILE),
    verifyCommand: env.VERIFY_COMMAND || "npm run verify",
    agentsMd: readOptional(path.join(repoDir, "AGENTS.md")),
  });
  process.stdout.write(`${prompt}\n`);
}

function runCommentCli(env) {
  const changed = String(env.CHANGED_FILES || "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const body = formatAutofixComment({
    attempt: Number(env.ATTEMPT || 1),
    maxAttempts: Number(env.MAX_ATTEMPTS || 2),
    status: env.AUTOFIX_STATUS || "failed",
    provider: env.RESOLVED_PROVIDER || "auto",
    failedRunId: env.FAILED_RUN_ID || "",
    commitSha: env.COMMIT_SHA || "",
    changedFiles: changed,
    detail: readOptional(env.DETAIL_FILE),
  });
  process.stdout.write(`${body}\n`);
}

function runCli() {
  const args = process.argv.slice(2);
  if (args.includes("--check")) return runCheckCli(process.env);
  if (args.includes("--prompt")) return runPromptCli(process.env);
  if (args.includes("--comment")) return runCommentCli(process.env);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
