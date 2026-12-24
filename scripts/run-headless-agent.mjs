#!/usr/bin/env node
/**
 * Provider-agnostic headless coding agent runner (Claude Code, Codex CLI, Gemini CLI).
 * Installs provider CLIs into an isolated temp dir, runs verify-and-repair loops,
 * and enforces fail-closed Out-of-Scope file boundaries.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { toPosix } from "../src/check/glob.mjs";
import {
  buildExecutionPrompt,
  buildPrReviewPacket,
  buildRepairPrompt,
  checkForbiddenPaths,
  classifyAutoMergeSafety,
  DEFAULT_PROTECTED_GLOBS,
  detectRiskFlags,
  mergeForbiddenGlobs,
  parseOutOfScopePaths,
  tailLines,
} from "./agent-prompt-builder.mjs";
import {
  buildProviderCommand,
  defaultRunCommand,
  ensureProviderInstalled,
  PINNED_PROVIDER_VERSIONS,
  PROVIDER_PRIORITY,
  PROVIDER_SPECS,
  resolveProvider,
} from "./agent-providers.mjs";

export {
  buildProviderCommand,
  checkForbiddenPaths,
  ensureProviderInstalled,
  PINNED_PROVIDER_VERSIONS,
  PROVIDER_PRIORITY,
  PROVIDER_SPECS,
  resolveProvider,
};

export function resolveBaseRef(opts = {}) {
  const { cwd = process.cwd(), baseRef = "", runCommand = defaultRunCommand } = opts;
  const explicit = String(baseRef ?? "").trim();
  if (explicit) return explicit;
  try {
    return String(runCommand("git", ["rev-parse", "HEAD"], { cwd }) ?? "").trim() || "HEAD";
  } catch {
    return "HEAD";
  }
}

export function listChangedFiles(opts = {}) {
  const { cwd = process.cwd(), baseRef = "HEAD", runCommand = defaultRunCommand } = opts;
  const files = new Set();
  const ref = String(baseRef || "HEAD").trim();
  const collect = (args) => {
    for (const entry of String(runCommand("git", args, { cwd }) ?? "").split("\0")) {
      const cleaned = toPosix(entry).replace(/^\.\//, "");
      if (cleaned) files.add(cleaned);
    }
  };
  try {
    collect(["diff", "--name-only", "-z", ref]);
    collect(["diff", "--cached", "--name-only", "-z", ref]);
  } catch {
    collect(["diff", "--name-only", "-z"]);
    collect(["diff", "--cached", "--name-only", "-z"]);
  }
  collect(["ls-files", "--others", "--exclude-standard", "-z"]);
  return [...files].sort();
}

function defaultRunVerify(verifyCommand, { cwd, env, runCommand = defaultRunCommand }) {
  try {
    const out = runCommand("bash", ["-euo", "pipefail", "-c", verifyCommand], { cwd, env });
    return { ok: true, exitCode: 0, output: String(out ?? "") };
  } catch (err) {
    const combined =
      [err?.stdout, err?.stderr].filter((s) => typeof s === "string" && s).join("\n") ||
      (err instanceof Error ? err.message : String(err));
    return { ok: false, exitCode: Number(err?.status ?? 1), output: combined };
  }
}

function defaultExecProvider(opts) {
  const { command, args } = buildProviderCommand(opts.provider, opts);
  const env =
    opts.provider === "gemini" ? { ...opts.env, GEMINI_CLI_TRUST_WORKSPACE: "true" } : opts.env;
  return opts.runCommand(command, args, { cwd: opts.cwd, env });
}

const parseNonNegativeInt = (raw, fallback) => {
  const n = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

function buildFinalOutcome(ctx, changedFiles, forbiddenCheck, verifyPassed, lastOutput, attempts) {
  const ok = verifyPassed && forbiddenCheck.ok && changedFiles.length > 0;
  let reason = "passed";
  if (!forbiddenCheck.ok) reason = "forbidden_paths";
  else if (!verifyPassed) reason = "verify_failed";
  else if (changedFiles.length === 0) reason = "no_changes";
  const autoArgs = {
    labels: ctx.issue?.labels ?? [],
    changedFiles,
    allowAutomerge: ctx.allowAutomerge === true,
  };
  return {
    ok,
    reason,
    provider: ctx.provider,
    model: ctx.model,
    attempts,
    verifyPassed,
    verifyOutputTail: tailLines(lastOutput, 120),
    changedFiles,
    forbiddenGlobs: ctx.forbiddenGlobs,
    forbiddenViolations: forbiddenCheck.violations,
    riskFlags: detectRiskFlags(changedFiles),
    automergeSafe: ok && classifyAutoMergeSafety(autoArgs),
  };
}

function runVerifyLoop(ctx) {
  let attempts = 0;
  let verifyPassed = false;
  let lastOutput = "";
  const gitCtx = { cwd: ctx.repoDir, baseRef: ctx.baseRef, runCommand: ctx.runCommand };
  const verifyCtx = { cwd: ctx.verifyCwd, env: ctx.env, runCommand: ctx.runCommand };

  for (let attempt = 0; attempt <= ctx.maxRetries; attempt += 1) {
    attempts = attempt + 1;
    const prompt =
      attempt === 0
        ? ctx.initialPrompt
        : buildRepairPrompt({ ...ctx, verifyOutput: lastOutput, attempt });
    ctx.execProvider({ ...ctx, prompt, cwd: ctx.repoDir });
    const stepFiles = ctx.getChangedFiles(gitCtx);
    const stepForbidden = checkForbiddenPaths(stepFiles, ctx.forbiddenGlobs);
    if (!stepForbidden.ok) {
      return buildFinalOutcome(ctx, stepFiles, stepForbidden, false, "", attempts);
    }
    if (!ctx.verifyCommand.trim()) {
      verifyPassed = true;
      break;
    }
    const res = ctx.runVerify(ctx.verifyCommand, verifyCtx);
    lastOutput = res.output ?? "";
    if (res.ok) {
      verifyPassed = true;
      break;
    }
  }

  const changedFiles = ctx.getChangedFiles(gitCtx);
  const forbiddenCheck = checkForbiddenPaths(changedFiles, ctx.forbiddenGlobs);
  return buildFinalOutcome(ctx, changedFiles, forbiddenCheck, verifyPassed, lastOutput, attempts);
}

const DEFAULT_RUN_OPTIONS = {
  workingDirectory: ".",
  issue: {},
  forbiddenGlobs: [],
  requestedProvider: "auto",
  model: "",
  maxTurns: 25,
  verifyCommand: "npm run verify",
  maxVerifyRetries: 2,
  allowAutomerge: false,
  baseRef: "",
  toolsDir: "",
  runCommand: defaultRunCommand,
  installProvider: ensureProviderInstalled,
  execProvider: defaultExecProvider,
  runVerify: defaultRunVerify,
  getChangedFiles: listChangedFiles,
};

export function runHeadlessAgent(options = {}) {
  const cfg = { ...DEFAULT_RUN_OPTIONS, repoDir: process.cwd(), env: process.env, ...options };
  const repoDir = path.resolve(cfg.repoDir);
  const provider = resolveProvider({ ...cfg, issueLabels: cfg.issue?.labels ?? [] });
  const baseRef = resolveBaseRef({
    cwd: repoDir,
    baseRef: cfg.baseRef || cfg.env?.BASE_SHA,
    runCommand: cfg.runCommand,
  });
  const built =
    cfg.prompt !== undefined
      ? {
          prompt: String(cfg.prompt),
          forbiddenGlobs: mergeForbiddenGlobs(
            parseOutOfScopePaths(cfg.issue?.body ?? ""),
            DEFAULT_PROTECTED_GLOBS,
            cfg.forbiddenGlobs
          ),
        }
      : buildExecutionPrompt({ ...cfg, repoDir });
  return runVerifyLoop({
    ...cfg,
    repoDir,
    baseRef,
    verifyCwd: path.resolve(repoDir, cfg.workingDirectory || "."),
    verifyCommand: String(cfg.verifyCommand ?? ""),
    provider,
    initialPrompt: built.prompt,
    forbiddenGlobs: built.forbiddenGlobs,
    toolsBinDir: cfg.installProvider(provider, cfg),
    maxRetries: parseNonNegativeInt(cfg.maxVerifyRetries, 2),
  });
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--allow-automerge") opts.allowAutomerge = true;
    else if (argv[i].startsWith("--") && i + 1 < argv.length) {
      opts[argv[i].slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return opts;
}

function loadCliConfig(argv, env) {
  const cli = parseCliArgs(argv);
  const opt = (flag, key, fallback = "") => cli[flag] ?? env[key] ?? fallback;
  const issuePath = opt("issue-json", "ISSUE_JSON_PATH");
  const issue =
    issuePath && fs.existsSync(issuePath)
      ? JSON.parse(fs.readFileSync(issuePath, "utf8"))
      : env.ISSUE_JSON
        ? JSON.parse(env.ISSUE_JSON)
        : {};
  const maxRetriesRaw = opt("max-verify-retries", "MAX_VERIFY_RETRIES", "2");
  return {
    issue,
    resultPath: opt("result-path", "RESULT_PATH"),
    prBodyPath: opt("pr-body-path", "PR_BODY_PATH"),
    branch: env.BRANCH_NAME ?? "",
    runOptions: {
      repoDir: opt("repo-dir", "REPO_DIR", process.cwd()),
      workingDirectory: opt("working-directory", "WORKING_DIRECTORY", "."),
      issue,
      prompt: cli.prompt ?? (env.AGENT_PROMPT || undefined),
      requestedProvider: opt("provider", "AGENT_PROVIDER", "auto"),
      model: opt("model", "AGENT_MODEL"),
      baseRef: opt("base-ref", "BASE_SHA"),
      maxTurns: parseNonNegativeInt(opt("max-turns", "AGENT_MAX_TURNS", "25"), 25) || 25,
      verifyCommand: opt("verify", "VERIFY_COMMAND", "npm run verify"),
      maxVerifyRetries: parseNonNegativeInt(maxRetriesRaw, 2),
      allowAutomerge:
        cli.allowAutomerge === true || String(env.ALLOW_AUTOMERGE ?? "").toLowerCase() === "true",
      toolsDir: opt("tools-dir", "TOOLS_DIR"),
      env,
    },
  };
}

function writeJson(filePath, data) {
  if (filePath) fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function runCli() {
  const cfg = loadCliConfig(process.argv.slice(2), process.env);
  let result;
  try {
    result = runHeadlessAgent(cfg.runOptions);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    writeJson(cfg.resultPath, { ok: false, reason: "error", error });
    throw err;
  }
  writeJson(cfg.resultPath, result);
  if (cfg.prBodyPath) {
    const packet = buildPrReviewPacket({
      ...result,
      issue: cfg.issue,
      branch: cfg.branch,
      verifyCommand: cfg.runOptions.verifyCommand,
    });
    fs.writeFileSync(cfg.prBodyPath, packet, "utf8");
  }
  if (!result.ok) {
    console.error(`::error title=Headless Agent Failed::reason=${result.reason}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    runCli();
  } catch (err) {
    console.error(
      `::error title=Headless Agent Error::${err instanceof Error ? err.message : err}`
    );
    process.exit(1);
  }
}
