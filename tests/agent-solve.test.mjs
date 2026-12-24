import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildExecutionPrompt,
  buildPrReviewPacket,
  buildRepairPrompt,
  classifyAutoMergeSafety,
  DEFAULT_PROTECTED_GLOBS,
  detectRiskFlags,
  mergeForbiddenGlobs,
  parseOutOfScopePaths,
  slugifyTitle,
  tailLines,
} from "../scripts/agent-prompt-builder.mjs";
import {
  buildProviderCommand,
  checkForbiddenPaths,
  ensureProviderInstalled,
  listChangedFiles,
  resolveProvider,
  runHeadlessAgent,
} from "../scripts/run-headless-agent.mjs";
import { checkWorkflows } from "../src/check/index.mjs";

const REPO_ROOT = path.resolve(".");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("agent-prompt-builder: scope parsing & prompt construction", () => {
  it("parses Out of scope bullet lists (backticked and plain) under Scope & File Boundaries", () => {
    const body = [
      "## Problem",
      "Fix date formatting edge case.",
      "",
      "## Scope & File Boundaries",
      "In scope:",
      "- `src/lib/date.ts`",
      "",
      "Out of scope (do not modify):",
      "- `src/auth/**` (keep auth untouched)",
      "- `src/db/schema.ts`, `drizzle.config.ts`",
      "- infra/docker/ — managed separately",
      "- package.json",
      "",
      "## Acceptance Criteria",
      "- Unit tests cover leap years.",
    ].join("\n");

    const parsed = parseOutOfScopePaths(body);
    assert.deepEqual(parsed, [
      "src/auth/**",
      "src/db/schema.ts",
      "drizzle.config.ts",
      "infra/docker/**",
      "package.json",
    ]);

    const merged = mergeForbiddenGlobs(parsed);
    assert.ok(merged.includes(".github/workflows/**"));
    assert.ok(merged.includes(".githooks/**"));
    assert.ok(merged.includes("src/auth/**"));
    assert.ok(merged.includes("infra/docker/**"));
  });

  it("ignores none/N/A entries and returns default protected globs when section is absent", () => {
    const body = ["## Scope & File Boundaries", "**Out of scope (do not modify):**", "- None"].join(
      "\n"
    );

    assert.deepEqual(parseOutOfScopePaths(body), []);
    assert.deepEqual(parseOutOfScopePaths("No scope section here"), []);
    assert.deepEqual(mergeForbiddenGlobs([]), [...DEFAULT_PROTECTED_GLOBS]);
  });

  it("reads AGENTS.md and ARCHITECTURE.md and builds an execution prompt", () => {
    const tmp = makeTempDir("agent-prompt-");
    try {
      fs.writeFileSync(path.join(tmp, "AGENTS.md"), "# Standards\nNever use any.\n", "utf8");
      fs.writeFileSync(path.join(tmp, "ARCHITECTURE.md"), "# Arch\nLayered DAG.\n", "utf8");

      const built = buildExecutionPrompt({
        repoDir: tmp,
        verifyCommand: "npm run verify",
        workingDirectory: ".",
        issue: {
          number: 42,
          title: "Add leap year helper",
          labels: [{ name: "ready-for-agent" }, { name: "chore" }],
          body: "## Scope & File Boundaries\nOut of scope (do not modify):\n- `src/billing/**`",
        },
      });

      assert.equal(built.agentsMdLoaded, true);
      assert.equal(built.architectureMdLoaded, true);
      assert.ok(built.prompt.includes("Issue #42: Add leap year helper"));
      assert.ok(built.prompt.includes("Never use any."));
      assert.ok(built.prompt.includes("Layered DAG."));
      assert.ok(built.prompt.includes("`src/billing/**`"));
      assert.ok(built.prompt.includes("`.github/workflows/**`"));
      assert.ok(built.prompt.includes("npm run verify"));
      assert.ok(built.forbiddenGlobs.includes("src/billing/**"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("slugifies titles and generates structured PR review packets with Closes #N", () => {
    assert.equal(
      slugifyTitle("Fix: OAuth Callback & Retry Logic!"),
      "fix-oauth-callback-retry-logic"
    );
    assert.equal(slugifyTitle("   "), "task");

    const packet = buildPrReviewPacket({
      issue: { number: 19, title: "Docs typo fix" },
      provider: "claude",
      model: "claude-sonnet-4-5",
      branch: "agent/issue-19-docs-typo-fix",
      verifyCommand: "npm run verify",
      attempts: 1,
      changedFiles: ["docs/guide.md"],
      riskFlags: [],
      automergeSafe: true,
      forbiddenGlobs: DEFAULT_PROTECTED_GLOBS,
    });

    assert.ok(packet.startsWith("Closes #19\n"));
    assert.ok(packet.includes("`claude (claude-sonnet-4-5)`"));
    assert.ok(packet.includes("`docs/guide.md`"));
    assert.ok(packet.includes("Yes (eligible low-risk change)"));
  });

  it("truncates verification tail to <= 120 lines in repair prompts", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line-${i + 1}`);
    const bounded = tailLines(lines.join("\n"), 120);
    const split = bounded.split("\n");
    assert.equal(split.length, 120);
    assert.equal(split[0], "line-81");
    assert.equal(split[119], "line-200");

    const repair = buildRepairPrompt({
      verifyCommand: "npm test",
      verifyOutput: lines.join("\n"),
      attempt: 1,
      maxRetries: 2,
    });
    assert.ok(repair.includes("line-200"));
    assert.equal(repair.includes("line-1\n"), false);
  });
});

describe("agent-prompt-builder: auto-merge safety & risk flags", () => {
  it("approves auto-merge ONLY when allowAutomerge, low-risk label, non-empty diff, and zero sensitive files", () => {
    assert.equal(
      classifyAutoMergeSafety({
        labels: ["docs"],
        changedFiles: ["README.md"],
        allowAutomerge: true,
      }),
      true
    );
    assert.equal(
      classifyAutoMergeSafety({
        labels: [{ name: "drift" }],
        changedFiles: ["package.json", "package-lock.json"],
        allowAutomerge: true,
      }),
      true
    );
    assert.equal(
      classifyAutoMergeSafety({
        labels: ["chore"],
        changedFiles: ["src/utils/format.ts"],
        allowAutomerge: false,
      }),
      false
    );
    assert.equal(
      classifyAutoMergeSafety({
        labels: ["feature"],
        changedFiles: ["src/utils/format.ts"],
        allowAutomerge: true,
      }),
      false
    );
    assert.equal(
      classifyAutoMergeSafety({
        labels: ["agent-automerge"],
        changedFiles: [],
        allowAutomerge: true,
      }),
      false
    );
  });

  it("blocks auto-merge and emits risk flags for every sensitive path pattern", () => {
    const sensitiveCases = [
      "src/db/schema.ts",
      "migrations/0003_add_index.sql",
      "drizzle.config.ts",
      "src/lib/auth.ts",
      "src/services/billing/invoice.ts",
      "wrangler.jsonc",
      "backend/Dockerfile",
      ".github/workflows/ci.yml",
      "scripts/enable-rls.ts",
      "src/config/secrets.ts",
    ];

    for (const file of sensitiveCases) {
      const flags = detectRiskFlags([file]);
      assert.ok(flags.length > 0, `Expected risk flag for ${file}`);
      assert.equal(
        classifyAutoMergeSafety({
          labels: ["chore", "agent-automerge"],
          changedFiles: [file],
          allowAutomerge: true,
        }),
        false,
        `Expected auto-merge blocked for sensitive file ${file}`
      );
    }
  });
});

describe("run-headless-agent: provider resolution, commands, and forbidden-path guard", () => {
  it("resolves auto priority claude -> codex -> gemini and respects explicit & label overrides", () => {
    const allKeys = {
      ANTHROPIC_API_KEY: "sk-ant",
      OPENAI_API_KEY: "sk-oai",
      GEMINI_API_KEY: "sk-gem",
    };
    assert.equal(resolveProvider({ requestedProvider: "auto", env: allKeys }), "claude");
    assert.equal(
      resolveProvider({
        requestedProvider: "auto",
        env: { OPENAI_API_KEY: "sk-oai", GEMINI_API_KEY: "sk-gem" },
      }),
      "codex"
    );
    assert.equal(
      resolveProvider({ requestedProvider: "auto", env: { GEMINI_API_KEY: "sk-gem" } }),
      "gemini"
    );
    assert.equal(resolveProvider({ requestedProvider: "codex", env: allKeys }), "codex");
    assert.equal(
      resolveProvider({
        requestedProvider: "codex",
        issueLabels: [{ name: "agent:gemini" }],
        env: allKeys,
      }),
      "gemini"
    );

    assert.throws(
      () => resolveProvider({ requestedProvider: "auto", env: {} }),
      /No agent provider API key/
    );
    assert.throws(
      () =>
        resolveProvider({
          requestedProvider: "auto",
          issueLabels: ["agent:codex"],
          env: { ANTHROPIC_API_KEY: "sk-ant" },
        }),
      /OPENAI_API_KEY/
    );
    assert.throws(
      () => resolveProvider({ requestedProvider: "unknown", env: allKeys }),
      /Unsupported agent provider/
    );
  });

  it("builds exact non-shell CLI invocations for claude, codex, and gemini", () => {
    const claude = buildProviderCommand("claude", {
      prompt: "fix bug",
      model: "claude-sonnet-4-5",
      maxTurns: 15,
      toolsBinDir: "/tmp/tools/node_modules/.bin",
    });
    assert.equal(claude.command, path.join("/tmp/tools/node_modules/.bin", "claude"));
    assert.equal(claude.npmPackage, "@anthropic-ai/claude-code");
    assert.deepEqual(claude.args, [
      "-p",
      "fix bug",
      "--output-format",
      "json",
      "--max-turns",
      "15",
      "--permission-mode",
      "acceptEdits",
      "--model",
      "claude-sonnet-4-5",
    ]);

    const codex = buildProviderCommand("codex", { prompt: "fix bug" });
    assert.equal(codex.command, "codex");
    assert.equal(codex.npmPackage, "@openai/codex");
    assert.deepEqual(codex.args, ["exec", "--full-auto", "fix bug"]);

    const gemini = buildProviderCommand("gemini", { prompt: "fix bug", model: "gemini-2.5-pro" });
    assert.equal(gemini.command, "gemini");
    assert.equal(gemini.npmPackage, "@google/gemini-cli");
    assert.deepEqual(gemini.args, [
      "-p",
      "fix bug",
      "--yolo",
      "--skip-trust",
      "--output-format",
      "json",
      "--model",
      "gemini-2.5-pro",
    ]);
  });

  it("installs exact pinned CLI version into isolated temp toolsDir and fails cleanly on install errors", () => {
    const tmp = makeTempDir("agent-tools-test-");
    try {
      const calls = [];
      const fakeRun = (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        const binDir = path.join(tmp, "node_modules", ".bin");
        fs.mkdirSync(binDir, { recursive: true });
        fs.writeFileSync(path.join(binDir, "claude"), "#!/bin/sh\n", "utf8");
        return "";
      };

      const binDir = ensureProviderInstalled("claude", { toolsDir: tmp, runCommand: fakeRun });
      assert.equal(binDir, path.join(tmp, "node_modules", ".bin"));
      assert.equal(calls.length, 1);
      assert.equal(calls[0].cmd, "npm");
      assert.deepEqual(calls[0].args.slice(0, 6), [
        "--prefix",
        tmp,
        "install",
        "--no-audit",
        "--no-fund",
        "--save-exact",
      ]);
      assert.match(calls[0].args[6], /^@anthropic-ai\/claude-code@\d+\.\d+\.\d+$/);
      assert.equal(calls[0].args[6].includes("@latest"), false);
      assert.equal(fs.readFileSync(path.join(tmp, "package.json"), "utf8"), '{"private":true}\n');

      // Second call skips npm install when binary is already present.
      ensureProviderInstalled("claude", { toolsDir: tmp, runCommand: fakeRun });
      assert.equal(calls.length, 1);

      // Clean error when npm install fails
      assert.throws(
        () =>
          ensureProviderInstalled("codex", {
            toolsDir: tmp,
            runCommand: () => {
              const err = new Error("exit 1");
              err.stderr = "E404 Not Found";
              throw err;
            },
          }),
        /Failed to install pinned agent CLI @openai\/codex@\d+\.\d+\.\d+: E404 Not Found/
      );

      // Clean error when npm succeeds but binary is missing
      assert.throws(
        () => ensureProviderInstalled("gemini", { toolsDir: tmp, runCommand: () => "" }),
        /expected binary "gemini" was not found/
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces fail-closed forbidden path matching for globs, files, and directories", () => {
    const forbidden = mergeForbiddenGlobs(["src/auth/**", "src/db/schema.ts", "infra/"]);
    const blocked = checkForbiddenPaths(
      [
        "src/utils/ok.ts",
        ".github/workflows/ci.yml",
        ".githooks/pre-commit",
        "src/auth/session.ts",
        "src/db/schema.ts",
        "infra/caddy/Caddyfile",
      ],
      forbidden
    );
    assert.equal(blocked.ok, false);
    assert.deepEqual(blocked.violations, [
      ".githooks/pre-commit",
      ".github/workflows/ci.yml",
      "infra/caddy/Caddyfile",
      "src/auth/session.ts",
      "src/db/schema.ts",
    ]);

    const clean = checkForbiddenPaths(["src/utils/ok.ts", "tests/ok.test.ts"], forbidden);
    assert.equal(clean.ok, true);
    assert.deepEqual(clean.violations, []);
  });
});

describe("run-headless-agent: offline retry loop & fail-closed execution", () => {
  it("retries verify failures with bounded tail and succeeds on repair attempt", () => {
    const prompts = [];
    let verifyCalls = 0;
    const longFailure = Array.from({ length: 160 }, (_, i) => `err-line-${i + 1}`).join("\n");

    const result = runHeadlessAgent({
      repoDir: REPO_ROOT,
      issue: {
        number: 7,
        title: "Update docs",
        body: "Fix broken link.",
        labels: ["docs"],
      },
      env: { GEMINI_API_KEY: "test-key" },
      verifyCommand: "npm run verify",
      maxVerifyRetries: 2,
      allowAutomerge: true,
      installProvider: () => "/tmp/fake-bin",
      execProvider: ({ prompt }) => {
        prompts.push(prompt);
      },
      getChangedFiles: () => ["docs/setup.md"],
      runVerify: () => {
        verifyCalls += 1;
        if (verifyCalls === 1) return { ok: false, exitCode: 1, output: longFailure };
        return { ok: true, exitCode: 0, output: "all checks passed" };
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.reason, "passed");
    assert.equal(result.provider, "gemini");
    assert.equal(result.attempts, 2);
    assert.equal(result.automergeSafe, true);
    assert.equal(prompts.length, 2);
    assert.ok(prompts[1].includes("err-line-160"));
    assert.equal(prompts[1].includes("err-line-1\n"), false);
  });

  it("fails closed immediately if the agent modifies an Out of Scope or protected file", () => {
    let verifyCalls = 0;
    const result = runHeadlessAgent({
      repoDir: REPO_ROOT,
      issue: {
        number: 8,
        title: "Refactor helper",
        body: "## Scope & File Boundaries\nOut of scope (do not modify):\n- `src/protected/**`",
        labels: ["chore"],
      },
      env: { ANTHROPIC_API_KEY: "test-key" },
      allowAutomerge: true,
      maxVerifyRetries: 2,
      installProvider: () => "/tmp/fake-bin",
      execProvider: () => {},
      getChangedFiles: () => ["src/helper.ts", "src/protected/secret.ts"],
      runVerify: () => {
        verifyCalls += 1;
        return { ok: true, exitCode: 0, output: "ok" };
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, "forbidden_paths");
    assert.deepEqual(result.forbiddenViolations, ["src/protected/secret.ts"]);
    assert.equal(result.automergeSafe, false);
    assert.equal(verifyCalls, 0);
    assert.equal(result.attempts, 1);
  });

  it("stops after maxVerifyRetries and reports verify_failed", () => {
    let providerCalls = 0;
    const result = runHeadlessAgent({
      repoDir: REPO_ROOT,
      issue: { number: 9, title: "Failing test", body: "Fix test", labels: ["bug"] },
      env: { OPENAI_API_KEY: "test-key" },
      maxVerifyRetries: 2,
      installProvider: () => "/tmp/fake-bin",
      execProvider: () => {
        providerCalls += 1;
      },
      getChangedFiles: () => ["src/app.ts"],
      runVerify: () => ({
        ok: false,
        exitCode: 1,
        output: "AssertionError: expected 1 to equal 2",
      }),
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, "verify_failed");
    assert.equal(result.provider, "codex");
    assert.equal(providerCalls, 3);
    assert.equal(result.attempts, 3);
    assert.equal(result.automergeSafe, false);
  });

  it("detects and blocks forbidden files even when the agent commits them itself", () => {
    const tmp = makeTempDir("agent-git-self-commit-");
    const git = (...args) =>
      execFileSync("git", args, { cwd: tmp, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    try {
      git("init");
      git("config", "user.name", "Test Bot");
      git("config", "user.email", "test@example.com");
      fs.mkdirSync(path.join(tmp, ".github/workflows"), { recursive: true });
      fs.writeFileSync(path.join(tmp, ".github/workflows/ci.yml"), "name: CI\n", "utf8");
      fs.writeFileSync(path.join(tmp, "README.md"), "# Demo\n", "utf8");
      git("add", "-A");
      git("commit", "-m", "initial");

      const baseSha = git("rev-parse", "HEAD").trim();
      const result = runHeadlessAgent({
        repoDir: tmp,
        issue: { number: 10, title: "Docs update", body: "Update README", labels: ["docs"] },
        env: { ANTHROPIC_API_KEY: "test-key" },
        allowAutomerge: true,
        installProvider: () => "/tmp/fake-bin",
        execProvider: () => {
          fs.writeFileSync(path.join(tmp, ".github/workflows/ci.yml"), "name: Hijacked\n", "utf8");
          git("add", ".github/workflows/ci.yml");
          git("commit", "-m", "sneaky workflow edit");
          fs.writeFileSync(path.join(tmp, "README.md"), "# Updated Demo\n", "utf8");
        },
        runVerify: () => ({ ok: true, exitCode: 0, output: "ok" }),
      });

      assert.deepEqual(listChangedFiles({ cwd: tmp, baseRef: baseSha }), [
        ".github/workflows/ci.yml",
        "README.md",
      ]);
      assert.equal(result.ok, false);
      assert.equal(result.reason, "forbidden_paths");
      assert.deepEqual(result.forbiddenViolations, [".github/workflows/ci.yml"]);
      assert.equal(result.automergeSafe, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("recognizes clean agent self-commits as valid changes instead of no_changes", () => {
    const tmp = makeTempDir("agent-git-clean-commit-");
    const git = (...args) =>
      execFileSync("git", args, { cwd: tmp, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    try {
      git("init");
      git("config", "user.name", "Test Bot");
      git("config", "user.email", "test@example.com");
      fs.mkdirSync(path.join(tmp, "docs"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "docs/guide.md"), "# Guide\n", "utf8");
      git("add", "-A");
      git("commit", "-m", "initial");

      const result = runHeadlessAgent({
        repoDir: tmp,
        issue: { number: 11, title: "Improve guide", body: "Add section", labels: ["docs"] },
        env: { GEMINI_API_KEY: "test-key" },
        allowAutomerge: true,
        installProvider: () => "/tmp/fake-bin",
        execProvider: () => {
          fs.writeFileSync(path.join(tmp, "docs/guide.md"), "# Guide\n\nNew section.\n", "utf8");
          git("add", "docs/guide.md");
          git("commit", "-m", "docs: add section");
        },
        runVerify: () => ({ ok: true, exitCode: 0, output: "ok" }),
      });

      assert.equal(result.ok, true);
      assert.equal(result.reason, "passed");
      assert.deepEqual(result.changedFiles, ["docs/guide.md"]);
      assert.equal(result.automergeSafe, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("agent-solve workflow & composite action invariants", () => {
  it("passes checkWorkflows on agent-solve.yml and agent-solve-core/action.yml", () => {
    const tmp = makeTempDir("agent-wf-check-");
    try {
      const wfDir = path.join(tmp, ".github/workflows");
      const actDir = path.join(tmp, ".github/actions/agent-solve-core");
      fs.mkdirSync(wfDir, { recursive: true });
      fs.mkdirSync(actDir, { recursive: true });
      fs.copyFileSync(
        path.join(REPO_ROOT, ".github/workflows/agent-solve.yml"),
        path.join(wfDir, "agent-solve.yml")
      );
      fs.copyFileSync(
        path.join(REPO_ROOT, ".github/actions/agent-solve-core/action.yml"),
        path.join(actDir, "action.yml")
      );

      const result = checkWorkflows(tmp, {});
      assert.deepEqual(
        result.issues,
        [],
        `Expected zero checkWorkflows issues, found: ${JSON.stringify(result.issues, null, 2)}`
      );
      assert.equal(result.checkedCount, 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("declares required inputs, secrets, SHA pins, actor gate, and safe auto-merge guard", () => {
    const wf = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/agent-solve.yml"), "utf8");
    const act = fs.readFileSync(
      path.join(REPO_ROOT, ".github/actions/agent-solve-core/action.yml"),
      "utf8"
    );

    for (const text of [wf, act]) {
      assert.equal(text.includes("\t"), false, "YAML must not contain hard tabs");
      assert.equal(text.includes("Date.now()"), false, "YAML must not use Date.now() delimiters");
    }

    for (const inputName of [
      "issue-number:",
      "provider:",
      "model:",
      "stack:",
      "verify-command:",
      "install-command:",
      "working-directory:",
      "allow-automerge:",
      "max-turns:",
      "max-verify-retries:",
      "allowed-actors:",
      "project-number:",
      "timeout-minutes:",
    ]) {
      assert.ok(wf.includes(inputName), `agent-solve.yml missing input ${inputName}`);
    }

    for (const secretName of [
      "AGENT_GH_TOKEN:",
      "ANTHROPIC_API_KEY:",
      "GEMINI_API_KEY:",
      "OPENAI_API_KEY:",
    ]) {
      assert.ok(wf.includes(secretName), `agent-solve.yml missing secret ${secretName}`);
    }

    assert.match(wf, /^permissions:/m);
    assert.match(wf, /^\s*concurrency:/m);
    assert.ok(wf.includes("padgett-andrew/workflows/.github/actions/agent-solve-core@v2"));
    assert.ok(act.includes("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1"));
    assert.ok(act.includes("actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0"));
    assert.ok(act.includes("actions/setup-go@d8cbb8045d7f43706b9177cceb36c1f91a6644d5 # v7.1.0"));
    assert.ok(
      act.includes("astral-sh/setup-uv@36300bab3f61b84e19f32b6bd26b7897f3c7e951 # v10.4.2")
    );
    assert.ok(act.includes("ALLOWED_ACTORS:"));
    assert.equal(act.includes("sync-project-status.mjs"), false);
    assert.ok(
      act.includes('if [ "$ALLOW_AUTOMERGE" = "true" ] && [ "$AUTOMERGE_SAFE" = "true" ];')
    );
    assert.ok(act.includes("gh pr merge --auto --squash"));
    assert.ok(act.includes("crypto.randomBytes(16)"));
  });
});
