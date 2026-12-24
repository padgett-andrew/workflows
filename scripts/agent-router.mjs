#!/usr/bin/env node
/**
 * Intent-driven router for autonomous GitHub Issues and PR comments.
 * Replaces manual label choreography with slash commands (/solve, /spec, /fix),
 * structured agent-created issue detection, and owner-gated auto-triage.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildProviderCommand,
  ensureProviderInstalled,
  resolveProvider,
} from "./run-headless-agent.mjs";

const VALID_PROVIDERS = new Set(["auto", "claude", "codex", "gemini"]);
const SLASH_CMD_REGEX =
  /^\s*\/(solve|spec)(?:\s+(auto|claude|codex|gemini))?(?:\s+(--automerge))?\s*$/im;

export function parseAllowedActors(raw) {
  return String(raw ?? "padgett-andrew")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isAuthorizedActor(actor, allowedActors) {
  const login = String(actor ?? "")
    .trim()
    .toLowerCase();
  if (!login) return false;
  return parseAllowedActors(allowedActors).includes(login);
}

export function parseSlashCommand(text) {
  const match = SLASH_CMD_REGEX.exec(String(text ?? ""));
  if (!match) return null;
  const command = match[1].toLowerCase();
  const requestedProvider = (match[2] ?? "auto").toLowerCase();
  const provider = VALID_PROVIDERS.has(requestedProvider) ? requestedProvider : "auto";
  const allowAutomerge = Boolean(match[3]);
  return { command, provider, allowAutomerge };
}

export function isStructuredAgentTask(body) {
  const text = String(body ?? "");
  const hasGoal = /^##\s+Goal\b/im.test(text);
  const hasCriteria = /^##\s+(?:Behavioral\s+)?Acceptance\s+Criteria\b/im.test(text);
  const hasCheckboxes = /^\s*-\s+\[\s\]\s+\S+/m.test(text);
  return hasGoal && hasCriteria && hasCheckboxes;
}

function makeNoop(issueNumber, reason) {
  return {
    action: "noop",
    reason,
    targetNumber: Number(issueNumber) || 0,
    provider: "auto",
    allowAutomerge: false,
  };
}

function routeCommentEvent(num, isPullRequestComment, commentBody, defaultAutomerge) {
  const cmd = parseSlashCommand(commentBody);
  if (!cmd) return makeNoop(num, "no_slash_command");
  if (isPullRequestComment) return makeNoop(num, "issue_command_on_pr");
  return {
    action: cmd.command,
    reason: `slash_${cmd.command}`,
    targetNumber: num,
    provider: cmd.provider,
    allowAutomerge: cmd.allowAutomerge || Boolean(defaultAutomerge),
  };
}

function routeIssueOpenedEvent(num, issueTitle, issueBody, autoTriage, defaultAutomerge) {
  if (/^dependency dashboard$/i.test(String(issueTitle).trim())) {
    return makeNoop(num, "ignored_dashboard_issue");
  }
  const cmd = parseSlashCommand(issueBody);
  if (cmd && (cmd.command === "solve" || cmd.command === "spec")) {
    return {
      action: cmd.command,
      reason: `body_slash_${cmd.command}`,
      targetNumber: num,
      provider: cmd.provider,
      allowAutomerge: cmd.allowAutomerge || Boolean(defaultAutomerge),
    };
  }
  if (autoTriage && isStructuredAgentTask(issueBody)) {
    return {
      action: "solve",
      reason: "structured_agent_task",
      targetNumber: num,
      provider: "auto",
      allowAutomerge: Boolean(defaultAutomerge),
    };
  }
  if (autoTriage) {
    return {
      action: "triage",
      reason: "bare_issue_auto_triage",
      targetNumber: num,
      provider: "auto",
      allowAutomerge: Boolean(defaultAutomerge),
    };
  }
  return makeNoop(num, "auto_triage_disabled");
}

export function routeGitHubEvent({
  eventName,
  eventAction = "",
  actor = "",
  allowedActors = "padgett-andrew",
  issueNumber = 0,
  issueTitle = "",
  issueBody = "",
  issueLabel = "",
  isPullRequestComment = false,
  commentBody = "",
  autoTriage = true,
  defaultAutomerge = false,
} = {}) {
  if (!isAuthorizedActor(actor, allowedActors)) return makeNoop(issueNumber, "unauthorized_actor");
  const num = Number(issueNumber) || 0;
  if (num <= 0) return makeNoop(0, "missing_item_number");

  if (eventName === "issue_comment" && eventAction === "created") {
    return routeCommentEvent(num, isPullRequestComment, commentBody, defaultAutomerge);
  }
  if (eventName === "issues" && eventAction === "labeled") {
    if (String(issueLabel).trim() !== "ready-for-agent") return makeNoop(num, "unhandled_label");
    return {
      action: "solve",
      reason: "label_ready_for_agent",
      targetNumber: num,
      provider: "auto",
      allowAutomerge: Boolean(defaultAutomerge),
    };
  }
  if (eventName === "issues" && eventAction === "opened") {
    return routeIssueOpenedEvent(num, issueTitle, issueBody, autoTriage, defaultAutomerge);
  }
  return makeNoop(num, "no_matching_rule");
}

export function buildTriageOrSpecPrompt({
  mode = "triage",
  repoName = "",
  issueNumber = 0,
  issueTitle = "",
  issueBody = "",
  agentsMd = "",
  architectureMd = "",
} = {}) {
  const header =
    mode === "spec"
      ? `You are acting as a concise solo-founder Product Manager for ${repoName}. Produce a tight executable spec for issue #${issueNumber}.`
      : `You are triaging newly opened issue #${issueNumber} in ${repoName}. Decide if it is clear and bounded enough for immediate autonomous execution, or if it needs a quick spec/clarification first.`;

  const outputContract =
    mode === "spec"
      ? [
          "Do NOT modify any files in the repository. Inspect files read-only as needed.",
          "Print ONLY a clean Markdown comment containing:",
          "1. **User Outcome & Non-Goals** (2-3 bullets, applying the End-User Value Test and zero-AI-by-default restraint).",
          "2. **Executable Acceptance Criteria / Evals** (concrete checkboxes testable before merge).",
          "3. **Scope & Out-of-Scope File Boundaries** (exact paths in scope and lock files out of scope).",
          "4. **Vertical Slices** (if >1 slice, list conflict-free sub-issues; otherwise state ready for single-PR execution).",
          "End with: `Reply /solve when ready for the autonomous agent to implement.`",
        ]
      : [
          "Do NOT modify any files in the repository. Inspect files read-only as needed.",
          "Start your response with EXACTLY one verdict line: `VERDICT: READY` or `VERDICT: NEEDS_SPEC`.",
          "- Choose `VERDICT: READY` if the request is unambiguous, bounded to a single PR, and does not require major product/UX tradeoffs.",
          "- Choose `VERDICT: NEEDS_SPEC` if key requirements, UX choices, or multi-repo/schema boundaries need owner input.",
          "After the verdict line, write a concise Markdown summary:",
          "- If `READY`: list the exact in-scope files, out-of-scope files, and acceptance checks to guide immediate execution.",
          "- If `NEEDS_SPEC`: ask 2-3 sharp multiple-choice questions and propose a clean slice plan, ending with `Reply /solve to run immediately or /spec to generate a full slice plan.`",
        ];

  const sections = [
    header,
    "",
    `## Issue #${issueNumber}: ${issueTitle}`,
    issueBody || "(no body provided)",
  ];
  if (agentsMd) sections.push("", "## Repository AGENTS.md (excerpt)", agentsMd.slice(0, 3500));
  if (architectureMd) {
    sections.push("", "## Repository ARCHITECTURE.md (excerpt)", architectureMd.slice(0, 2000));
  }
  sections.push("", "## Output Contract", ...outputContract);
  return sections.join("\n");
}

export function parseTriageVerdict(output) {
  const match = /^\s*VERDICT:\s*(READY|NEEDS_SPEC)\s*$/im.exec(String(output ?? ""));
  const verdict = match ? match[1].toUpperCase() : "NEEDS_SPEC";
  const body = String(output ?? "")
    .replace(/^\s*VERDICT:\s*(?:READY|NEEDS_SPEC)\s*\r?\n?/im, "")
    .trim();
  return { verdict, body };
}

export function extractAgentText(rawOutput) {
  const trimmed = String(rawOutput ?? "").trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed);
    const candidate = parsed?.result ?? parsed?.response ?? parsed?.text ?? parsed?.output;
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  } catch {
    // Plain text / non-JSON CLI output is returned as-is.
  }
  return trimmed;
}

function defaultRun(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 20 * 1024 * 1024,
    ...options,
  });
}

const FORBIDDEN_READONLY_FLAGS = new Set(["--yolo", "--full-auto", "acceptEdits", "--skip-trust"]);

export function assertReadonlyArgs(args) {
  for (const arg of args) {
    if (FORBIDDEN_READONLY_FLAGS.has(arg)) {
      throw new Error(`Refusing unsafe write/auto-approve flag "${arg}" in read-only mode`);
    }
  }
}

export function verifyCleanWorktree(repoDir, runCommand = defaultRun) {
  let statusOut = "";
  try {
    statusOut = String(runCommand("git", ["status", "--porcelain"], { cwd: repoDir }) ?? "");
  } catch (err) {
    const detail =
      [err?.stderr, err?.stdout].filter((s) => typeof s === "string" && s.trim()).join("\n") ||
      (err instanceof Error ? err.message : String(err));
    throw new Error(`Read-only worktree verification failed (git status): ${detail.trim()}`);
  }
  const dirty = statusOut.trim();
  if (dirty) {
    throw new Error(`Read-only agent unexpectedly modified the working tree:\n${dirty}`);
  }
}

export function runReadonlyAgent({
  mode = "triage",
  repoDir = process.cwd(),
  repoName = "",
  issueNumber = 0,
  issueTitle = "",
  issueBody = "",
  provider = "auto",
  model = "",
  env = process.env,
  runCommand = defaultRun,
  ensureInstalled = ensureProviderInstalled,
} = {}) {
  const resolved = resolveProvider({ requestedProvider: provider, env });
  const prompt = buildTriageOrSpecPrompt({
    mode,
    repoName,
    issueNumber,
    issueTitle,
    issueBody,
    agentsMd: readOptional(path.join(repoDir, "AGENTS.md")),
    architectureMd: readOptional(path.join(repoDir, "ARCHITECTURE.md")),
  });
  const binDir = ensureInstalled(resolved, { env, runCommand });
  const { command, args } = buildProviderCommand(resolved, {
    prompt,
    model,
    maxTurns: 6,
    toolsBinDir: binDir,
    readOnly: true,
  });
  assertReadonlyArgs(args);
  const raw = runCommand(command, args, { cwd: repoDir, env });
  verifyCleanWorktree(repoDir, runCommand);
  const text = extractAgentText(raw);
  if (mode === "triage") {
    const { verdict, body } = parseTriageVerdict(text);
    const header =
      verdict === "READY"
        ? "### Autonomous Triage — Ready to Execute\n"
        : "### Autonomous Triage — Needs Clarification\n";
    return { ok: true, provider: resolved, verdict, commentBody: `${header}\n${body}`.trim() };
  }
  return {
    ok: true,
    provider: resolved,
    verdict: "SPEC",
    commentBody: `### Autonomous Spec\n\n${text}`.trim(),
  };
}

function readOptional(filePath) {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
}

function runReadonlyCli(env) {
  const result = runReadonlyAgent({
    mode: env.ROUTER_MODE || "triage",
    repoDir: env.REPO_DIR || process.cwd(),
    repoName: env.TARGET_REPO || "",
    issueNumber: Number(env.ISSUE_NUMBER || 0),
    issueTitle: env.ISSUE_TITLE || "",
    issueBody: env.ISSUE_BODY || "",
    provider: env.PROVIDER || "auto",
    model: env.MODEL || "",
  });
  if (env.RESULT_FILE) {
    fs.writeFileSync(env.RESULT_FILE, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function runRouteCli(env) {
  const decision = routeGitHubEvent({
    eventName: env.EVENT_NAME,
    eventAction: env.EVENT_ACTION,
    actor: env.EVENT_ACTOR,
    allowedActors: env.ALLOWED_ACTORS || "padgett-andrew",
    issueNumber: Number(env.ISSUE_NUMBER || 0),
    issueTitle: env.ISSUE_TITLE || "",
    issueBody: env.ISSUE_BODY || "",
    issueLabel: env.ISSUE_LABEL || "",
    isPullRequestComment: env.IS_PR_COMMENT === "true",
    commentBody: env.COMMENT_BODY || "",
    autoTriage: env.AUTO_TRIAGE !== "false",
    defaultAutomerge: env.ALLOW_AUTOMERGE === "true",
  });
  if (env.GITHUB_OUTPUT) {
    const out = [
      `action=${decision.action}`,
      `reason=${decision.reason}`,
      `target_number=${decision.targetNumber}`,
      `provider=${decision.provider}`,
      `allow_automerge=${decision.allowAutomerge}`,
    ].join("\n");
    fs.appendFileSync(env.GITHUB_OUTPUT, `${out}\n`);
  }
  process.stdout.write(`${JSON.stringify(decision)}\n`);
}

function runCli() {
  if (process.argv.includes("--run-readonly")) return runReadonlyCli(process.env);
  return runRouteCli(process.env);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
