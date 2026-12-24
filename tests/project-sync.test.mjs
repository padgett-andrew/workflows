import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  bootstrapPortfolio,
  CANONICAL_LABELS,
  parseBootstrapArgs,
  selectTargetRepos,
  verifyProjectColumns,
} from "../scripts/bootstrap-project.mjs";
import {
  ADD_PROJECT_ITEM_MUTATION,
  findStatusFieldAndOption,
  ITEM_NODE_QUERY,
  PROJECT_QUERY,
  PROJECT_STATUS_COLUMNS,
  parseSyncCliArgs,
  resolveTargetStatusFromEvent,
  syncProjectItemStatus,
  UPDATE_PROJECT_ITEM_FIELD_MUTATION,
} from "../scripts/sync-project-status.mjs";
import { checkWorkflows } from "../src/check/index.mjs";

const REPO_ROOT = path.resolve(".");
const WORKFLOW_FILE = path.join(REPO_ROOT, ".github/workflows/project-sync.yml");
const PORTFOLIO_MANIFEST_PATH = path.join(REPO_ROOT, "configs/portfolio.json");

function makeSampleProject(optionNames = PROJECT_STATUS_COLUMNS, includeStatusField = true) {
  const nodes = [{ id: "PVTF_title", name: "Title" }];
  if (includeStatusField) {
    nodes.push({
      id: "PVTSSF_status",
      name: "Status",
      options: optionNames.map((name, idx) => ({ id: `opt_${idx + 1}`, name })),
    });
  }
  return {
    id: "PVT_kwDOPortfolio",
    title: "Portfolio Roadmap",
    fields: { nodes },
  };
}

describe("sync-project-status.mjs — event-to-status mapping", () => {
  it("maps issue lifecycle events and label precedence cleanly", () => {
    assert.equal(resolveTargetStatusFromEvent({ eventName: "issues", action: "opened" }), "Inbox");
    assert.equal(
      resolveTargetStatusFromEvent({ eventName: "issues", action: "labeled", labels: ["spec"] }),
      "Spec"
    );
    assert.equal(
      resolveTargetStatusFromEvent({
        eventName: "issues",
        action: "labeled",
        labels: [{ name: "spec" }, { name: "ready-for-agent" }],
      }),
      "Ready for Agent"
    );
    assert.equal(
      resolveTargetStatusFromEvent({
        eventName: "issues",
        action: "labeled",
        labels: ["ready-for-agent", "agent-in-progress"],
      }),
      "In Progress"
    );
    assert.equal(
      resolveTargetStatusFromEvent({
        eventName: "issues",
        action: "labeled",
        labels: ["agent-in-progress", "agent-review"],
      }),
      "In Review"
    );
    assert.equal(
      resolveTargetStatusFromEvent({
        eventName: "issues",
        action: "unlabeled",
        labels: [],
      }),
      "Inbox"
    );
    assert.equal(
      resolveTargetStatusFromEvent({
        eventName: "issues",
        action: "closed",
        labels: ["agent-in-progress"],
      }),
      "Done"
    );
  });

  it("maps pull request and review events cleanly", () => {
    assert.equal(
      resolveTargetStatusFromEvent({ eventName: "pull_request", action: "opened", draft: true }),
      "In Progress"
    );
    assert.equal(
      resolveTargetStatusFromEvent({ eventName: "pull_request", action: "opened", draft: false }),
      "In Review"
    );
    assert.equal(
      resolveTargetStatusFromEvent({ eventName: "pull_request", action: "converted_to_draft" }),
      "In Progress"
    );
    assert.equal(
      resolveTargetStatusFromEvent({ eventName: "pull_request", action: "ready_for_review" }),
      "In Review"
    );
    assert.equal(
      resolveTargetStatusFromEvent({ eventName: "pull_request", action: "closed", merged: true }),
      "Done"
    );
    assert.equal(
      resolveTargetStatusFromEvent({ eventName: "pull_request", action: "closed", merged: false }),
      null
    );
    assert.equal(
      resolveTargetStatusFromEvent({
        eventName: "pull_request_review",
        action: "submitted",
        reviewState: "changes_requested",
      }),
      "In Progress"
    );
    assert.equal(
      resolveTargetStatusFromEvent({
        eventName: "pull_request_review",
        action: "submitted",
        reviewState: "approved",
      }),
      "In Review"
    );
    assert.equal(resolveTargetStatusFromEvent({ eventName: "push", action: "created" }), null);
  });
});

describe("sync-project-status.mjs — GraphQL field matching & sync flow", () => {
  it("matches all 6 canonical Status columns (exact and case-insensitive)", () => {
    const project = makeSampleProject();
    for (const column of PROJECT_STATUS_COLUMNS) {
      const match = findStatusFieldAndOption(project, column);
      assert.equal(match.ok, true);
      assert.equal(match.fieldId, "PVTSSF_status");
      assert.equal(match.optionName, column);
    }

    const ciMatch = findStatusFieldAndOption(project, "  ready for agent ");
    assert.equal(ciMatch.ok, true);
    assert.equal(ciMatch.optionName, "Ready for Agent");
  });

  it("returns actionable diagnostics when Status field or target column is missing", () => {
    const noField = findStatusFieldAndOption(makeSampleProject([], false), "In Review");
    assert.equal(noField.ok, false);
    assert.equal(noField.reason, "missing_status_field");
    assert.match(noField.message, /missing a single-select "Status" field/i);

    const missingCol = findStatusFieldAndOption(
      makeSampleProject(["Inbox", "In Progress", "Done"]),
      "Ready for Agent"
    );
    assert.equal(missingCol.ok, false);
    assert.equal(missingCol.reason, "missing_status_option");
    assert.equal(missingCol.missingOption, "Ready for Agent");
    assert.deepEqual(missingCol.availableOptions, ["Inbox", "In Progress", "Done"]);
    assert.match(missingCol.message, /Ready for Agent/);
    assert.match(missingCol.message, /Inbox, In Progress, Done/);
  });

  it("adds the item idempotently and updates its Status via injectable GraphQL client", () => {
    const calls = [];
    const logs = [];
    const mockGraphql = (query, variables) => {
      calls.push({ query, variables });
      if (query === PROJECT_QUERY) {
        return { user: { projectV2: makeSampleProject() } };
      }
      if (query === ITEM_NODE_QUERY) {
        return { repository: { issueOrPullRequest: { id: "I_kwDOItem42", __typename: "Issue" } } };
      }
      if (query === ADD_PROJECT_ITEM_MUTATION) {
        return { addProjectV2ItemById: { item: { id: "PVTI_item42" } } };
      }
      if (query === UPDATE_PROJECT_ITEM_FIELD_MUTATION) {
        return { updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_item42" } } };
      }
      throw new Error(`Unexpected query: ${query}`);
    };

    const result = syncProjectItemStatus(
      {
        owner: "padgett-andrew",
        projectNumber: "3",
        repo: "padgett-andrew/workflows",
        itemNumber: "42",
        itemKind: "issue",
        targetStatus: "Ready for Agent",
        token: "ghp_test_token",
      },
      { graphql: mockGraphql, log: (msg) => logs.push(msg) }
    );

    assert.equal(result.synced, true);
    assert.equal(result.skipped, false);
    assert.equal(result.projectId, "PVT_kwDOPortfolio");
    assert.equal(result.projectItemId, "PVTI_item42");
    assert.equal(result.optionId, "opt_3");
    assert.equal(result.status, "Ready for Agent");
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[0].variables, { owner: "padgett-andrew", number: 3 });
    assert.deepEqual(calls[1].variables, {
      repoOwner: "padgett-andrew",
      repoName: "workflows",
      itemNumber: 42,
    });
    assert.deepEqual(calls[2].variables, {
      projectId: "PVT_kwDOPortfolio",
      contentId: "I_kwDOItem42",
    });
    assert.deepEqual(calls[3].variables, {
      projectId: "PVT_kwDOPortfolio",
      itemId: "PVTI_item42",
      fieldId: "PVTSSF_status",
      optionId: "opt_3",
    });
    assert.equal(logs.length, 1);
    assert.match(logs[0], /Synced padgett-andrew\/workflows#42/);
  });

  it("gracefully no-ops with ::notice:: when PROJECT_NUMBER or token is empty", () => {
    let called = false;
    const mockGraphql = () => {
      called = true;
      return {};
    };
    const logs = [];

    const noProject = syncProjectItemStatus(
      {
        owner: "padgett-andrew",
        projectNumber: "",
        repo: "padgett-andrew/workflows",
        itemNumber: "10",
        targetStatus: "Inbox",
        token: "ghp_test",
      },
      { graphql: mockGraphql, log: (m) => logs.push(m) }
    );
    assert.equal(noProject.synced, false);
    assert.equal(noProject.skipped, true);
    assert.equal(noProject.reason, "missing_project_number");
    assert.equal(called, false);
    assert.match(logs[0], /^::notice::/);

    const noToken = syncProjectItemStatus(
      {
        owner: "padgett-andrew",
        projectNumber: "1",
        repo: "padgett-andrew/workflows",
        itemNumber: "10",
        targetStatus: "Inbox",
        token: "",
      },
      { graphql: mockGraphql, log: (m) => logs.push(m) }
    );
    assert.equal(noToken.synced, false);
    assert.equal(noToken.skipped, true);
    assert.equal(noToken.reason, "missing_token");
    assert.equal(called, false);
    assert.match(logs[1], /^::notice::/);
  });

  it("exits 0 cleanly from CLI when PROJECT_NUMBER or token is unset", () => {
    const noProjectOut = execFileSync(process.execPath, ["scripts/sync-project-status.mjs"], {
      cwd: REPO_ROOT,
      env: { PATH: process.env.PATH, PROJECT_OWNER: "padgett-andrew", PROJECT_NUMBER: "" },
      encoding: "utf8",
    });
    assert.match(noProjectOut, /::notice::.*PROJECT_NUMBER/);

    const noTokenOut = execFileSync(process.execPath, ["scripts/sync-project-status.mjs"], {
      cwd: REPO_ROOT,
      env: { PATH: process.env.PATH, PROJECT_OWNER: "padgett-andrew", PROJECT_NUMBER: "3" },
      encoding: "utf8",
    });
    assert.match(noTokenOut, /::notice::.*GH_TOKEN\/GITHUB_TOKEN/);
  });

  it("throws actionable errors when project or Status column is missing during sync", () => {
    assert.throws(
      () =>
        syncProjectItemStatus(
          {
            owner: "padgett-andrew",
            projectNumber: "9",
            repo: "workflows",
            itemNumber: "1",
            targetStatus: "In Review",
          },
          { graphql: () => ({ user: { projectV2: null } }), log: () => {} }
        ),
      /Project v2 #9 not found/
    );

    assert.throws(
      () =>
        syncProjectItemStatus(
          {
            owner: "padgett-andrew",
            projectNumber: "3",
            repo: "workflows",
            itemNumber: "1",
            targetStatus: "Ready for Agent",
          },
          {
            graphql: () => ({ user: { projectV2: makeSampleProject(["Inbox", "Done"]) } }),
            log: () => {},
          }
        ),
      /Status column "Ready for Agent" not found/
    );
  });

  it("parses CLI flags overriding environment variables", () => {
    const parsed = parseSyncCliArgs(
      [
        "--owner",
        "custom-user",
        "--project=7",
        "--repo",
        "demo-app",
        "--number",
        "99",
        "--status=In Review",
        "--kind",
        "pull_request",
      ],
      {
        PROJECT_OWNER: "padgett-andrew",
        PROJECT_NUMBER: "1",
        TARGET_REPO: "padgett-andrew/workflows",
        ITEM_NUMBER: "1",
        TARGET_STATUS: "Inbox",
        ITEM_KIND: "issue",
        GH_TOKEN: "tok",
      }
    );
    assert.deepEqual(parsed, {
      owner: "custom-user",
      projectNumber: "7",
      repo: "demo-app",
      itemNumber: "99",
      targetStatus: "In Review",
      itemKind: "pull_request",
      token: "tok",
    });
  });
});

describe("bootstrap-project.mjs — canonical labels, dry-run & Project v2 verification", () => {
  it("defines all 10 canonical labels with valid 6-char hex colors and descriptions", () => {
    const expectedNames = [
      "ready-for-agent",
      "agent-in-progress",
      "agent-review",
      "agent-blocked",
      "agent-automerge",
      "spec",
      "drift",
      "agent:claude",
      "agent:codex",
      "agent:gemini",
    ];
    assert.deepEqual(
      CANONICAL_LABELS.map((l) => l.name),
      expectedNames
    );
    for (const label of CANONICAL_LABELS) {
      assert.match(label.color, /^[0-9A-Fa-f]{6}$/, `Invalid hex color for ${label.name}`);
      assert.ok(label.description.length > 5, `Description too short for ${label.name}`);
    }
  });

  it("plans all portfolio repos in --dry-run without invoking gh mutations", () => {
    const manifest = JSON.parse(fs.readFileSync(PORTFOLIO_MANIFEST_PATH, "utf8"));
    let mutated = false;
    const logs = [];
    const res = bootstrapPortfolio(
      { manifestPath: PORTFOLIO_MANIFEST_PATH, dryRun: true },
      {
        ensureLabel: () => {
          mutated = true;
        },
        log: (m) => logs.push(m),
      }
    );

    assert.equal(mutated, false);
    assert.equal(res.owner, manifest.owner);
    assert.equal(res.repos.length, manifest.repos.length);
    assert.equal(res.labelResults.length, manifest.repos.length * CANONICAL_LABELS.length);
    assert.ok(res.labelResults.every((r) => r.action === "dry-run"));
    assert.ok(logs.some((line) => line.includes("[dry-run]")));
  });

  it("filters to a single repo and invokes ensureLabel when dryRun is false", () => {
    const created = [];
    const res = bootstrapPortfolio(
      { manifestPath: PORTFOLIO_MANIFEST_PATH, repoFilter: "workflows", dryRun: false },
      {
        ensureLabel: (owner, repo, label) => created.push({ owner, repo, name: label.name }),
        log: () => {},
      }
    );

    assert.deepEqual(res.repos, ["workflows"]);
    assert.equal(created.length, CANONICAL_LABELS.length);
    assert.ok(created.every((c) => c.owner === "padgett-andrew" && c.repo === "workflows"));

    const manifest = JSON.parse(fs.readFileSync(PORTFOLIO_MANIFEST_PATH, "utf8"));
    assert.throws(
      () => selectTargetRepos(manifest, "nonexistent-repo"),
      /not found in portfolio manifest/
    );
  });

  it("verifies all 6 canonical columns on user Project v2 and prints exact instructions when missing", () => {
    const okRes = verifyProjectColumns(
      { owner: "padgett-andrew", projectNumber: "4" },
      { graphql: () => ({ user: { projectV2: makeSampleProject() } }) }
    );
    assert.equal(okRes.ok, true);
    assert.deepEqual(okRes.missingColumns, []);

    const missingRes = verifyProjectColumns(
      { owner: "padgett-andrew", projectNumber: "4" },
      {
        graphql: () => ({
          user: { projectV2: makeSampleProject(["Inbox", "In Progress", "Done"]) },
        }),
      }
    );
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.reason, "missing_columns");
    assert.deepEqual(missingRes.missingColumns, ["Spec", "Ready for Agent", "In Review"]);
    assert.match(missingRes.instructions, /Spec, Ready for Agent, In Review/);
    assert.match(missingRes.instructions, /users\/padgett-andrew\/projects\/4\/settings\/fields/);
    assert.match(missingRes.instructions, /gh project field-list 4 --owner padgett-andrew/);

    const missingFieldRes = verifyProjectColumns(
      { owner: "padgett-andrew", projectNumber: "4" },
      { graphql: () => ({ user: { projectV2: makeSampleProject([], false) } }) }
    );
    assert.equal(missingFieldRes.ok, false);
    assert.equal(missingFieldRes.reason, "missing_status_field");
    assert.match(missingFieldRes.instructions, /Single select field named "Status"/);

    const notFoundRes = verifyProjectColumns(
      { owner: "padgett-andrew", projectNumber: "99" },
      { graphql: () => ({ user: { projectV2: null } }) }
    );
    assert.equal(notFoundRes.ok, false);
    assert.equal(notFoundRes.reason, "project_not_found");
    assert.match(notFoundRes.instructions, /gh project list --owner padgett-andrew/);
  });

  it("parses bootstrap CLI flags cleanly and runs --dry-run from CLI", () => {
    assert.deepEqual(
      parseBootstrapArgs([
        "--dry-run",
        "--manifest",
        "custom.json",
        "--repo=weather",
        "--project",
        "5",
      ]),
      {
        manifestPath: "custom.json",
        repoFilter: "weather",
        projectNumber: "5",
        owner: "",
        dryRun: true,
      }
    );

    const out = execFileSync(
      process.execPath,
      ["scripts/bootstrap-project.mjs", "--dry-run", "--repo", "workflows"],
      { cwd: REPO_ROOT, encoding: "utf8" }
    );
    assert.match(
      out,
      /\[dry-run\] Would ensure label "ready-for-agent".*padgett-andrew\/workflows/
    );
    assert.match(out, /\[dry-run\] Would ensure label "agent:gemini".*padgett-andrew\/workflows/);
  });
});

describe(".github/workflows/project-sync.yml — workflow standards & contract", () => {
  it("passes checkWorkflows with zero issues", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "project-sync-wf-"));
    try {
      const wfDir = path.join(tmpDir, ".github/workflows");
      fs.mkdirSync(wfDir, { recursive: true });
      fs.copyFileSync(WORKFLOW_FILE, path.join(wfDir, "project-sync.yml"));
      const result = checkWorkflows(tmpDir, {});
      assert.deepEqual(
        result.issues,
        [],
        `Expected zero checkWorkflows issues, found: ${JSON.stringify(result.issues, null, 2)}`
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("declares expected workflow_call inputs, optional token fallback, concurrency, and pinned SHAs", () => {
    const text = fs.readFileSync(WORKFLOW_FILE, "utf8");
    assert.equal(text.includes("\t"), false, "project-sync.yml must not contain hard tabs");
    assert.match(text, /^permissions:\s*\n\s+contents:\s*read/m);
    assert.match(text, /^\s+concurrency:/m);
    assert.match(text, /timeout-minutes:\s*\$\{\{\s*inputs\.timeout-minutes\s*\}\}/);
    assert.ok(
      text.includes("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1"),
      "must SHA-pin actions/checkout"
    );
    assert.ok(
      text.includes("actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0"),
      "must SHA-pin actions/setup-node"
    );

    for (const inputName of [
      "project-owner:",
      "project-number:",
      "item-number:",
      "item-kind:",
      "target-status:",
      "timeout-minutes:",
    ]) {
      assert.ok(text.includes(inputName), `Missing workflow_call input ${inputName}`);
    }
    assert.ok(text.includes("PORTFOLIO_AUTOMATION_TOKEN:"), "Missing optional secret declaration");
    assert.ok(text.includes("::notice::"), "Missing graceful fallback/skip notice");
    assert.ok(text.includes("scripts/sync-project-status.mjs"), "Must execute sync script");
  });
});
