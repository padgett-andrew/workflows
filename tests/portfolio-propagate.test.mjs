import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  auditRepo,
  extractDriftedRepos,
  formatAuditMarkdown,
} from "../scripts/portfolio-audit.mjs";
import {
  applyDeterministicBumps,
  buildFleetPrBody,
  createDefaultClient,
  parseCliArgs,
  planRepoBumps,
  propagateFleet,
} from "../scripts/portfolio-propagate.mjs";
import { checkWorkflows } from "../src/check/workflows.mjs";

const REPO_ROOT = path.resolve(".");

function createMockManifest() {
  return {
    owner: "padgett-andrew",
    expectedNodeMajor: "24",
    expectedWorkflowsRef: "v2",
    expectedStandardsTag: "v2.2.1",
    expectedDesignTag: "v1.7.0",
    expectedDecisionEngineTag: "engine-v1.1.0",
    repos: [
      {
        name: "apadgett-com",
        tier: 1,
        stack: "astro-cf",
        usesNode: true,
        usesDesign: true,
        usesStandards: true,
        usesDecisionEngine: true,
        usesWorkflows: true,
        packageDirs: ["."],
        verifyCommand: "npm run verify",
      },
      {
        name: "personal-finance",
        tier: 1,
        stack: "solid-cf",
        usesNode: true,
        usesDesign: true,
        usesStandards: true,
        usesDecisionEngine: true,
        usesWorkflows: true,
        packageDirs: ["."],
        verifyCommand: "npm run verify",
      },
    ],
  };
}

describe("portfolio-audit decision-engine & --json drift extraction", () => {
  it("detects @apadgett/decision-engine drift and emits machine-readable drifted repo JSON", () => {
    const manifest = createMockManifest();
    const mockClient = {
      checkRepoAccess: () => ({ status: "ok" }),
      listWorkflowFiles: () => ({ status: "ok", files: [".github/workflows/ci.yml"] }),
      fetchFile: (_owner, repo, filePath) => {
        if (filePath === ".node-version") return { status: "ok", content: "24\n" };
        if (filePath === ".github/workflows/ci.yml") {
          return {
            status: "ok",
            content: "uses: padgett-andrew/workflows/.github/workflows/cf-verify.yml@v2\n",
          };
        }
        if (filePath === "package.json") {
          return {
            status: "ok",
            content: JSON.stringify({
              dependencies: {
                "@apadgett/design": "github:padgett-andrew/padgett-design#v1.7.0",
                "@apadgett/decision-engine":
                  repo === "apadgett-com"
                    ? "github:padgett-andrew/decision-lab#engine-v1.0.0"
                    : "github:padgett-andrew/decision-lab#engine-v1.1.0",
              },
              devDependencies: {
                "@apadgett/standards":
                  repo === "apadgett-com"
                    ? "github:padgett-andrew/workflows#v2.2.0"
                    : "github:padgett-andrew/workflows#v2.2.1",
              },
            }),
          };
        }
        return { status: "not_found" };
      },
    };

    const rows = manifest.repos.map((r) => auditRepo(manifest, r, mockClient));
    assert.equal(rows[0].name, "apadgett-com");
    assert.equal(rows[0].drifted, true);
    assert.equal(rows[0].decisionEngine, "`engine-v1.0.0`");
    assert.deepEqual(rows[0].driftReasons, ["standards", "decision-engine"]);

    assert.equal(rows[1].name, "personal-finance");
    assert.equal(rows[1].drifted, false);
    assert.equal(rows[1].decisionEngine, "`engine-v1.1.0`");

    const drifted = extractDriftedRepos(manifest, rows);
    assert.equal(drifted.length, 1);
    assert.deepEqual(drifted[0], {
      owner: "padgett-andrew",
      name: "apadgett-com",
      tier: 1,
      stack: "astro-cf",
      packageDirs: ["."],
      verifyCommand: "npm run verify",
      driftReasons: ["standards", "decision-engine"],
      targets: {
        nodeMajor: "24",
        workflowsRef: "v2",
        standardsTag: "v2.2.1",
        designTag: "v1.7.0",
        decisionEngineTag: "engine-v1.1.0",
      },
    });

    const md = formatAuditMarkdown(manifest, rows);
    assert.match(md, /@apadgett\/decision-engine#engine-v1\.1\.0/);
    assert.match(md, /\| `apadgett-com` \| T1 \|.*`engine-v1\.0\.0`/);
  });
});

describe("portfolio-propagate planning & deterministic file updates", () => {
  it("generates deterministic idempotent branch names regardless of drift reason order", () => {
    const manifest = createMockManifest();
    const baseItem = {
      owner: "padgett-andrew",
      name: "apadgett-com",
      tier: 1,
      stack: "astro-cf",
      packageDirs: ["."],
      verifyCommand: "npm run verify",
      targets: {
        nodeMajor: "24",
        standardsTag: "v2.2.1",
        designTag: "v1.7.0",
        decisionEngineTag: "engine-v1.1.0",
      },
    };

    const planA = planRepoBumps(
      {
        ...baseItem,
        driftReasons: ["standards", "design", "node", "workflows", "design(api-error)"],
      },
      manifest
    );
    const planB = planRepoBumps(
      { ...baseItem, driftReasons: ["node", "standards", "design"] },
      manifest
    );

    assert.equal(planA.branchName, planB.branchName);
    assert.match(planA.branchName, /^chore\/fleet-bump-/);
    assert.equal(planA.syncThemeInit, true);
    assert.deepEqual(
      planA.packageBumps.map((b) => b.reason),
      ["design", "standards"]
    );
    assert.deepEqual(planA.nodeBump, { reason: "node", targetMajor: "24" });

    const filtered = planRepoBumps(
      { ...baseItem, driftReasons: ["standards", "design", "decision-engine"] },
      manifest,
      { packageFilter: "decision-engine" }
    );
    assert.deepEqual(
      filtered.packageBumps.map((b) => b.packageName),
      ["@apadgett/decision-engine"]
    );
    assert.equal(filtered.syncThemeInit, false);
  });

  it("applies deterministic package.json, .node-version, and theme-init.js bumps in a temp dir", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-bump-test-"));
    try {
      fs.mkdirSync(path.join(tmp, "frontend/node_modules/@apadgett/design/src"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(tmp, "frontend/public"), { recursive: true });
      fs.writeFileSync(path.join(tmp, ".node-version"), "22\n", "utf8");
      fs.writeFileSync(
        path.join(tmp, "frontend/package.json"),
        `${JSON.stringify(
          {
            name: "demo-frontend",
            dependencies: {
              "@apadgett/design": "github:padgett-andrew/padgett-design#v1.6.0",
              "@apadgett/decision-engine": "github:padgett-andrew/decision-lab#engine-v1.0.0",
            },
            devDependencies: {
              "@apadgett/standards": "github:padgett-andrew/workflows#v2.1.0",
            },
          },
          null,
          2
        )}\n`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmp, "frontend/node_modules/@apadgett/design/src/theme-init.js"),
        "/* synced v1.7.0 */\ndocument.documentElement.dataset.theme = 'light';\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmp, "frontend/public/theme-init.js"),
        "/* stale v1.6.0 */\n",
        "utf8"
      );

      const plan = planRepoBumps({
        owner: "padgett-andrew",
        name: "macros",
        packageDirs: ["frontend"],
        verifyCommand: "make verify",
        driftReasons: ["standards", "design", "decision-engine", "node"],
        targets: {
          nodeMajor: "24",
          standardsTag: "v2.2.1",
          designTag: "v1.7.0",
          decisionEngineTag: "engine-v1.1.0",
        },
      });

      const res = applyDeterministicBumps(tmp, plan);
      assert.deepEqual(res.touchedPackageDirs, ["frontend"]);
      assert.ok(res.changedFiles.includes("frontend/package.json"));
      assert.ok(res.changedFiles.includes(".node-version"));
      assert.ok(res.changedFiles.includes("frontend/public/theme-init.js"));

      const updatedPkg = JSON.parse(
        fs.readFileSync(path.join(tmp, "frontend/package.json"), "utf8")
      );
      assert.equal(
        updatedPkg.dependencies["@apadgett/design"],
        "github:padgett-andrew/padgett-design#v1.7.0"
      );
      assert.equal(
        updatedPkg.dependencies["@apadgett/decision-engine"],
        "github:padgett-andrew/decision-lab#engine-v1.1.0"
      );
      assert.equal(
        updatedPkg.devDependencies["@apadgett/standards"],
        "github:padgett-andrew/workflows#v2.2.1"
      );
      assert.equal(fs.readFileSync(path.join(tmp, ".node-version"), "utf8"), "24\n");
      assert.match(
        fs.readFileSync(path.join(tmp, "frontend/public/theme-init.js"), "utf8"),
        /synced v1\.7\.0/
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("portfolio-propagate end-to-end orchestration (offline mocked)", () => {
  function seedMockRepo(repoDir) {
    fs.writeFileSync(
      path.join(repoDir, "package.json"),
      `${JSON.stringify(
        {
          name: "apadgett-com",
          dependencies: {
            "@apadgett/decision-engine": "github:padgett-andrew/decision-lab#engine-v1.0.0",
          },
          devDependencies: {
            "@apadgett/standards": "github:padgett-andrew/workflows#v2.2.0",
          },
        },
        null,
        2
      )}\n`,
      "utf8"
    );
  }

  it("opens auto-mergeable PR with zero LLM spend when deterministic verify passes and reuses existing fleet PR branch", () => {
    const calls = [];
    const results = propagateFleet({
      manifestPath: path.join(REPO_ROOT, "configs/portfolio.json"),
      repoFilter: "apadgett-com",
      allowAutomerge: true,
      client: {
        discoverDrifted: () => [
          {
            owner: "padgett-andrew",
            name: "apadgett-com",
            tier: 1,
            stack: "astro-cf",
            packageDirs: ["."],
            verifyCommand: "npm run verify",
            driftReasons: ["standards"],
            targets: { standardsTag: "v2.2.1", designTag: "v1.7.0", nodeMajor: "24" },
          },
        ],
        findOpenFleetPr: () => ({
          number: 42,
          headRefName: "chore/fleet-bump-standards-v2.2.0",
          url: "https://github.com/padgett-andrew/apadgett-com/pull/42",
        }),
        cloneRepo: (_o, _r, dir) => seedMockRepo(dir),
        prepareBranch: (_dir, branch, isExisting) => calls.push(["branch", branch, isExisting]),
        installDeps: (_dir, dirs) => calls.push(["install", dirs]),
        runVerify: () => ({ ok: true, output: "all checks passed" }),
        runAgentFallback: () => {
          calls.push(["agent-fallback"]);
          return { ok: true };
        },
        hasChanges: () => true,
        commitAndPush: (_dir, branch, _msg, force) => calls.push(["push", branch, force]),
        upsertPr: (opts) => {
          calls.push(["upsertPr", opts.branchName, opts.labels, opts.draft]);
          return { number: 42, url: opts.existingPr.url };
        },
        enableAutomerge: (_o, _r, num) => calls.push(["automerge", num]),
      },
    });

    assert.equal(results.length, 1);
    assert.equal(results[0].status, "pr-opened");
    assert.equal(results[0].branchName, "chore/fleet-bump-standards-v2.2.0");
    assert.equal(results[0].usedAgentFallback, false);
    assert.equal(results[0].verifyPassed, true);
    assert.equal(results[0].automerged, true);
    assert.deepEqual(results[0].labels, ["drift", "agent-automerge"]);
    assert.equal(
      calls.some((c) => c[0] === "agent-fallback"),
      false
    );
    assert.deepEqual(
      calls.find((c) => c[0] === "automerge"),
      ["automerge", 42]
    );
  });

  it("invokes headless agent fallback on verify failure, flags agent-review, and disables auto-merge", () => {
    let verifyCount = 0;
    let agentPromptSeen = "";
    let automergeCalled = false;
    let upsertPayload = null;

    const results = propagateFleet({
      manifestPath: path.join(REPO_ROOT, "configs/portfolio.json"),
      repoFilter: "apadgett-com",
      allowAutomerge: true,
      provider: "claude",
      client: {
        discoverDrifted: () => [
          {
            owner: "padgett-andrew",
            name: "apadgett-com",
            tier: 1,
            stack: "astro-cf",
            packageDirs: ["."],
            verifyCommand: "npm run verify",
            driftReasons: ["decision-engine"],
            targets: { decisionEngineTag: "engine-v1.1.0" },
          },
        ],
        findOpenFleetPr: () => null,
        cloneRepo: (_o, _r, dir) => seedMockRepo(dir),
        prepareBranch: () => {},
        installDeps: () => {},
        runVerify: () => {
          verifyCount += 1;
          return verifyCount === 1
            ? { ok: false, output: "TypeError: signature changed in engine-v1.1.0" }
            : { ok: true, output: "repaired and passing" };
        },
        runAgentFallback: ({ provider, prompt }) => {
          assert.equal(provider, "claude");
          agentPromptSeen = prompt;
          return { ok: true };
        },
        hasChanges: () => true,
        commitAndPush: () => {},
        upsertPr: (opts) => {
          upsertPayload = opts;
          return { number: 99, url: "https://github.com/padgett-andrew/apadgett-com/pull/99" };
        },
        enableAutomerge: () => {
          automergeCalled = true;
        },
      },
    });

    assert.equal(results.length, 1);
    assert.equal(results[0].status, "pr-agent-review");
    assert.equal(results[0].usedAgentFallback, true);
    assert.equal(results[0].verifyPassed, true);
    assert.equal(results[0].automerged, false);
    assert.deepEqual(results[0].labels, ["drift", "agent-review"]);
    assert.equal(automergeCalled, false);
    assert.equal(upsertPayload.draft, false);
    assert.match(agentPromptSeen, /signature changed in engine-v1\.1\.0/);
    assert.match(upsertPayload.body, /agent-review/);
    assert.match(upsertPayload.body, /auto-merge disabled/i);
  });

  it("supports --dry-run, PR body formatting, and CLI arg parsing", () => {
    const results = propagateFleet({
      manifestPath: path.join(REPO_ROOT, "configs/portfolio.json"),
      dryRun: true,
      client: {
        discoverDrifted: () => [
          {
            owner: "padgett-andrew",
            name: "weather",
            tier: 1,
            stack: "solid-cf",
            packageDirs: ["."],
            verifyCommand: "npm run verify",
            driftReasons: ["design"],
            targets: { designTag: "v1.7.0" },
          },
        ],
      },
    });

    assert.equal(results.length, 1);
    assert.equal(results[0].status, "dry-run");
    assert.equal(results[0].branchName, "chore/fleet-bump-design-v1.7.0");

    const body = buildFleetPrBody(results[0].plan, {
      usedAgentFallback: false,
      verifyPassed: true,
    });
    assert.match(body, /zero LLM fallback invoked/i);
    assert.match(body, /public\/theme-init\.js/);

    const parsed = parseCliArgs([
      "configs/portfolio.json",
      "--repo",
      "weather",
      "--package",
      "design",
      "--provider",
      "gemini",
      "--allow-automerge",
      "--dry-run",
    ]);
    assert.deepEqual(parsed, {
      manifestPath: "configs/portfolio.json",
      repoFilter: "weather",
      packageFilter: "design",
      dryRun: true,
      allowAutomerge: true,
      provider: "gemini",
    });
  });

  it("fetches remote branch ref, captures baseRef, diffs against baseRef, and handles clean self-commits in commitAndPush", () => {
    const executed = [];
    const client = createDefaultClient((cmd, args, opts) => {
      executed.push({ cmd, args, cwd: opts?.cwd });
      if (cmd === "git" && args[0] === "rev-parse") return "abc1234\n";
      if (cmd === "git" && args[0] === "diff" && args.includes("abc1234")) {
        return "package.json\0.github/workflows/ci.yml\0";
      }
      if (cmd === "git" && args[0] === "diff" && args.includes("--cached")) return "";
      return "";
    });

    client.prepareBranch("/tmp/mock-repo", "chore/fleet-bump-design-v1.7.0", true);
    assert.deepEqual(executed, [
      {
        cmd: "git",
        args: [
          "fetch",
          "--depth=1",
          "origin",
          "refs/heads/chore/fleet-bump-design-v1.7.0:refs/remotes/origin/chore/fleet-bump-design-v1.7.0",
        ],
        cwd: "/tmp/mock-repo",
      },
      {
        cmd: "git",
        args: ["checkout", "-B", "chore/fleet-bump-design-v1.7.0"],
        cwd: "/tmp/mock-repo",
      },
      {
        cmd: "git",
        args: ["rev-parse", "HEAD"],
        cwd: "/tmp/mock-repo",
      },
    ]);

    const changed = client.listChangedFiles("/tmp/mock-repo");
    assert.deepEqual(changed, [".github/workflows/ci.yml", "package.json"]);

    // When working tree has no staged diff (agent already committed), commitAndPush pushes without empty git commit
    executed.length = 0;
    client.commitAndPush(
      "/tmp/mock-repo",
      "chore/fleet-bump-design-v1.7.0",
      "chore(fleet): bump",
      true
    );
    assert.equal(
      executed.some((e) => e.cmd === "git" && e.args[0] === "commit"),
      false
    );
    assert.deepEqual(executed.at(-1)?.args, [
      "push",
      "--force-with-lease",
      "-u",
      "origin",
      "chore/fleet-bump-design-v1.7.0",
    ]);

    executed.length = 0;
    client.prepareBranch("/tmp/mock-repo", "chore/fleet-bump-standards-v2.2.1", false);
    assert.deepEqual(executed, [
      {
        cmd: "git",
        args: ["checkout", "-B", "chore/fleet-bump-standards-v2.2.1"],
        cwd: "/tmp/mock-repo",
      },
      {
        cmd: "git",
        args: ["rev-parse", "HEAD"],
        cwd: "/tmp/mock-repo",
      },
    ]);
  });

  it("propagates reason and forbiddenViolations from runAgentFallback --result-path or stderr", () => {
    let seenResultPath = "";
    let seenBaseRef = "";
    const clientWithResultFile = createDefaultClient((cmd, args) => {
      if (cmd === "git" && args[0] === "rev-parse") return "deadbeef\n";
      if (cmd === process.execPath) {
        seenResultPath = args[args.indexOf("--result-path") + 1];
        seenBaseRef = args[args.indexOf("--base-ref") + 1];
        fs.writeFileSync(
          seenResultPath,
          JSON.stringify({
            ok: false,
            reason: "forbidden_paths",
            forbiddenViolations: [".github/workflows/ci.yml"],
          }),
          "utf8"
        );
        const err = new Error("agent exited 1");
        err.stderr = "::error title=Headless Agent Failed::reason=forbidden_paths";
        throw err;
      }
      return "";
    });

    clientWithResultFile.prepareBranch("/tmp/mock-repo", "chore/fleet-bump-design-v1.7.0", false);
    const res1 = clientWithResultFile.runAgentFallback({
      repoDir: "/tmp/mock-repo",
      plan: { verifyCommand: "npm run verify" },
      provider: "claude",
      prompt: "fix regression",
    });
    assert.equal(seenBaseRef, "deadbeef");
    assert.equal(res1.ok, false);
    assert.equal(res1.reason, "forbidden_paths");
    assert.deepEqual(res1.forbiddenViolations, [".github/workflows/ci.yml"]);
    assert.equal(fs.existsSync(seenResultPath), false, "temp result file must be cleaned up");

    const clientStderrOnly = createDefaultClient((cmd) => {
      if (cmd === process.execPath) {
        const err = new Error("exit 1");
        err.stderr = "::error title=Headless Agent Failed::reason=forbidden_paths\n";
        throw err;
      }
      return "";
    });
    const res2 = clientStderrOnly.runAgentFallback({
      repoDir: "/tmp/mock-repo",
      plan: { verifyCommand: "npm run verify" },
      provider: "auto",
      prompt: "fix regression",
    });
    assert.equal(res2.ok, false);
    assert.equal(res2.reason, "forbidden_paths");
  });

  it("fails closed without committing or opening a PR when agent fallback touches forbidden paths", () => {
    const makeDrift = () => [
      {
        owner: "padgett-andrew",
        name: "apadgett-com",
        tier: 1,
        stack: "astro-cf",
        packageDirs: ["."],
        verifyCommand: "npm run verify",
        driftReasons: ["standards"],
        targets: { standardsTag: "v2.2.1" },
      },
    ];

    // Case 1: Dirty forbidden file left in repoDir even if verify passes afterward
    let committed = false;
    let prOpened = false;
    let verifyRuns = 0;
    const dirtyRes = propagateFleet({
      manifestPath: path.join(REPO_ROOT, "configs/portfolio.json"),
      repoFilter: "apadgett-com",
      allowAutomerge: true,
      client: {
        discoverDrifted: makeDrift,
        findOpenFleetPr: () => null,
        cloneRepo: (_o, _r, dir) => seedMockRepo(dir),
        prepareBranch: () => {},
        installDeps: () => {},
        runVerify: () => {
          verifyRuns += 1;
          return verifyRuns === 1 ? { ok: false, output: "lint failed" } : { ok: true, output: "" };
        },
        runAgentFallback: () => ({ ok: false, error: "exited 1" }),
        listChangedFiles: () => ["package.json", ".github/workflows/ci.yml"],
        hasChanges: () => true,
        commitAndPush: () => {
          committed = true;
        },
        upsertPr: () => {
          prOpened = true;
          return { number: 1, url: "" };
        },
      },
    });

    assert.equal(dirtyRes.length, 1);
    assert.equal(dirtyRes[0].status, "blocked-forbidden-paths");
    assert.equal(dirtyRes[0].automerged, false);
    assert.equal(dirtyRes[0].verifyPassed, false);
    assert.deepEqual(dirtyRes[0].forbiddenViolations, [".github/workflows/ci.yml"]);
    assert.equal(committed, false);
    assert.equal(prOpened, false);

    // Case 2: runAgentFallback reports reason === "forbidden_paths" directly
    let secondVerifyRan = false;
    const directRes = propagateFleet({
      manifestPath: path.join(REPO_ROOT, "configs/portfolio.json"),
      repoFilter: "apadgett-com",
      client: {
        discoverDrifted: makeDrift,
        findOpenFleetPr: () => null,
        cloneRepo: (_o, _r, dir) => seedMockRepo(dir),
        prepareBranch: () => {},
        installDeps: () => {},
        runVerify: (() => {
          let count = 0;
          return () => {
            count += 1;
            if (count > 1) secondVerifyRan = true;
            return { ok: false, output: "verify failed" };
          };
        })(),
        runAgentFallback: () => ({
          ok: false,
          reason: "forbidden_paths",
          forbiddenViolations: [".githooks/pre-commit"],
        }),
        listChangedFiles: () => [".githooks/pre-commit"],
        hasChanges: () => true,
        commitAndPush: () => {
          committed = true;
        },
        upsertPr: () => {
          prOpened = true;
          return { number: 2, url: "" };
        },
      },
    });

    assert.equal(directRes.length, 1);
    assert.equal(directRes[0].status, "blocked-forbidden-paths");
    assert.deepEqual(directRes[0].forbiddenViolations, [".githooks/pre-commit"]);
    assert.equal(secondVerifyRan, false);
    assert.equal(committed, false);
    assert.equal(prOpened, false);
  });
});

describe("portfolio-propagate.yml workflow compliance", () => {
  it("passes checkWorkflows and satisfies triggers, secrets hygiene, and security invariants", () => {
    const report = checkWorkflows(REPO_ROOT);
    const propIssues = report.issues.filter(
      (i) => i.file === ".github/workflows/portfolio-propagate.yml"
    );
    assert.deepEqual(propIssues, []);

    const yaml = fs.readFileSync(
      path.join(REPO_ROOT, ".github/workflows/portfolio-propagate.yml"),
      "utf8"
    );
    assert.match(yaml, /cron:\s*"0 15 \* \* 1"/);
    assert.match(yaml, /repository_dispatch:/);
    assert.match(yaml, /platform-release/);
    assert.match(yaml, /workflow_dispatch:/);
    for (const input of [
      "target-repo:",
      "package-filter:",
      "provider:",
      "allow-automerge:",
      "dry-run:",
    ]) {
      assert.ok(yaml.includes(input), `Expected workflow_dispatch input ${input}`);
    }
    assert.match(yaml, /timeout-minutes:\s*45/);
    assert.match(yaml, /^permissions:/m);
    assert.match(yaml, /^concurrency:/m);
    assert.match(yaml, /PORTFOLIO_AUTOMATION_TOKEN/);
    assert.match(yaml, /::notice::/);
    assert.equal(/\t/.test(yaml), false, "Workflow must not contain hard tabs");
  });
});
