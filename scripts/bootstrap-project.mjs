#!/usr/bin/env node
/**
 * Bootstraps canonical agent & workflow labels across portfolio repositories
 * listed in configs/portfolio.json and optionally verifies the 6 canonical
 * Status columns on a user-level GitHub Project v2.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  defaultGraphqlClient,
  PROJECT_QUERY,
  PROJECT_STATUS_COLUMNS,
} from "./sync-project-status.mjs";

export const CANONICAL_LABELS = Object.freeze([
  Object.freeze({
    name: "ready-for-agent",
    color: "0E8A16",
    description: "Task is scoped and ready for autonomous agent execution",
  }),
  Object.freeze({
    name: "agent-in-progress",
    color: "1D76DB",
    description: "Autonomous agent is actively implementing this task",
  }),
  Object.freeze({
    name: "agent-review",
    color: "5319E7",
    description: "Agent PR is open and awaiting human review",
  }),
  Object.freeze({
    name: "agent-blocked",
    color: "D93F0B",
    description: "Autonomous agent hit a blocker or failed verification",
  }),
  Object.freeze({
    name: "agent-automerge",
    color: "006B75",
    description: "Eligible for low-risk automated merge when CI passes",
  }),
  Object.freeze({
    name: "spec",
    color: "C5DEF5",
    description: "Product specification or architectural design in progress",
  }),
  Object.freeze({
    name: "drift",
    color: "FBCA04",
    description: "Standards, dependency, or workflow drift detected",
  }),
  Object.freeze({
    name: "agent:claude",
    color: "D97757",
    description: "Route task to Claude coding agent",
  }),
  Object.freeze({
    name: "agent:codex",
    color: "10A37F",
    description: "Route task to Codex coding agent",
  }),
  Object.freeze({
    name: "agent:gemini",
    color: "4285F4",
    description: "Route task to Gemini coding agent",
  }),
]);

export function defaultEnsureLabel(owner, repo, label) {
  execFileSync(
    "gh",
    [
      "label",
      "create",
      label.name,
      "--repo",
      `${owner}/${repo}`,
      "--color",
      label.color,
      "--description",
      label.description,
      "--force",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
}

export function selectTargetRepos(manifest, repoFilter = "") {
  const allRepos = (manifest?.repos ?? []).map((entry) => entry.name).filter(Boolean);
  const filter = String(repoFilter ?? "").trim();
  if (!filter) return allRepos;

  const normalizedFilter = filter.includes("/") ? filter.split("/").pop() : filter;
  const matched = allRepos.filter((name) => name === normalizedFilter);
  if (matched.length === 0) {
    throw new Error(
      `Repository "${repoFilter}" not found in portfolio manifest (available: ${allRepos.join(", ")}).`
    );
  }
  return matched;
}

export function ensureRepoLabels(
  { owner, repo, labels = CANONICAL_LABELS, dryRun = false },
  deps = {}
) {
  const ensureLabel = deps.ensureLabel ?? defaultEnsureLabel;
  const log = deps.log ?? console.log;
  const results = [];

  for (const label of labels) {
    if (dryRun) {
      log(`[dry-run] Would ensure label "${label.name}" (#${label.color}) on ${owner}/${repo}`);
      results.push({
        repo: `${owner}/${repo}`,
        name: label.name,
        color: label.color,
        description: label.description,
        action: "dry-run",
      });
    } else {
      ensureLabel(owner, repo, label);
      log(`Ensured label "${label.name}" (#${label.color}) on ${owner}/${repo}`);
      results.push({
        repo: `${owner}/${repo}`,
        name: label.name,
        color: label.color,
        description: label.description,
        action: "synced",
      });
    }
  }

  return results;
}

export function formatMissingColumnsInstructions({
  owner,
  projectNumber,
  projectTitle = "",
  missingColumns = [],
  existingColumns = [],
  missingStatusField = false,
  projectNotFound = false,
}) {
  const settingsUrl = `https://github.com/users/${owner}/projects/${projectNumber}/settings/fields`;
  if (projectNotFound) {
    return [
      `GitHub Project v2 #${projectNumber} was not found under user "${owner}".`,
      `1. List existing projects: gh project list --owner ${owner}`,
      `2. Or create a new project: gh project create --owner ${owner} --title "Portfolio Roadmap"`,
      `3. Then add the canonical Status columns (${PROJECT_STATUS_COLUMNS.join(", ")}) and re-run this script with --project <number>.`,
    ].join("\n");
  }

  const label = projectTitle ? `"${projectTitle}" (#${projectNumber})` : `#${projectNumber}`;
  if (missingStatusField) {
    return [
      `Project ${label} is missing a single-select "Status" field.`,
      `1. Open ${settingsUrl}`,
      `2. Create a Single select field named "Status" with options: ${PROJECT_STATUS_COLUMNS.join(", ")}`,
      `3. Verify via: gh project field-list ${projectNumber} --owner ${owner}`,
    ].join("\n");
  }

  const existingText = existingColumns.length > 0 ? existingColumns.join(", ") : "(none)";
  return [
    `Project ${label} is missing ${missingColumns.length} canonical Status column(s): ${missingColumns.join(", ")}.`,
    `Existing Status options: ${existingText}.`,
    `1. Open ${settingsUrl}`,
    `2. Select the "Status" field and add these missing options: ${missingColumns.join(", ")}`,
    `3. Verify via: gh project field-list ${projectNumber} --owner ${owner}`,
  ].join("\n");
}

function parseProjectNumber(value) {
  const str = String(value ?? "").trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid --project value "${value}" (expected a positive integer).`);
  }
  const num = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`Invalid --project value "${value}" (expected a positive integer).`);
  }
  return num;
}

export function verifyProjectColumns(
  { owner, projectNumber, requiredColumns = PROJECT_STATUS_COLUMNS },
  deps = {}
) {
  const graphql = deps.graphql ?? defaultGraphqlClient;
  const num = parseProjectNumber(projectNumber);
  const data = graphql(PROJECT_QUERY, { owner, number: num });
  const project = data?.user?.projectV2;

  if (!project?.id) {
    const instructions = formatMissingColumnsInstructions({
      owner,
      projectNumber: num,
      projectNotFound: true,
    });
    return {
      ok: false,
      reason: "project_not_found",
      owner,
      projectNumber: num,
      projectTitle: "",
      existingColumns: [],
      missingColumns: [...requiredColumns],
      instructions,
    };
  }

  const fields = project.fields?.nodes ?? [];
  const statusField = fields.find(
    (field) =>
      field &&
      typeof field.name === "string" &&
      field.name.trim().toLowerCase() === "status" &&
      Array.isArray(field.options)
  );
  const projectTitle = project.title ?? "";

  if (!statusField) {
    const instructions = formatMissingColumnsInstructions({
      owner,
      projectNumber: num,
      projectTitle,
      missingStatusField: true,
    });
    return {
      ok: false,
      reason: "missing_status_field",
      owner,
      projectNumber: num,
      projectTitle,
      existingColumns: [],
      missingColumns: [...requiredColumns],
      instructions,
    };
  }

  const existingColumns = statusField.options.map((opt) => opt.name);
  const existingSet = new Set(existingColumns.map((name) => String(name).trim().toLowerCase()));
  const missingColumns = requiredColumns.filter(
    (col) => !existingSet.has(String(col).trim().toLowerCase())
  );

  if (missingColumns.length > 0) {
    const instructions = formatMissingColumnsInstructions({
      owner,
      projectNumber: num,
      projectTitle,
      existingColumns,
      missingColumns,
    });
    return {
      ok: false,
      reason: "missing_columns",
      owner,
      projectNumber: num,
      projectTitle,
      existingColumns,
      missingColumns,
      instructions,
    };
  }

  return {
    ok: true,
    owner,
    projectNumber: num,
    projectTitle,
    existingColumns,
    missingColumns: [],
    instructions: "",
  };
}

export function bootstrapPortfolio(options = {}, deps = {}) {
  const log = deps.log ?? console.log;
  const manifestPath = options.manifestPath ?? "configs/portfolio.json";
  const manifest =
    options.manifest ?? JSON.parse(fs.readFileSync(path.resolve(manifestPath), "utf8"));
  const owner = String(options.owner || manifest.owner || "padgett-andrew").trim();
  const dryRun = Boolean(options.dryRun);
  const labels = options.labels ?? CANONICAL_LABELS;
  const repos = selectTargetRepos(manifest, options.repoFilter);

  const labelResults = [];
  for (const repo of repos) {
    labelResults.push(...ensureRepoLabels({ owner, repo, labels, dryRun }, deps));
  }

  let projectCheck = null;
  const rawProject = String(options.projectNumber ?? "").trim();
  if (rawProject) {
    projectCheck = verifyProjectColumns({ owner, projectNumber: rawProject }, deps);
    if (projectCheck.ok) {
      log(
        `Verified all ${PROJECT_STATUS_COLUMNS.length} canonical Status columns on ${owner} Project #${projectCheck.projectNumber}.`
      );
    } else {
      log(projectCheck.instructions);
    }
  }

  return { owner, dryRun, repos, labelResults, projectCheck };
}

const VALUE_FLAGS = {
  "--manifest": "manifestPath",
  "--repo": "repoFilter",
  "--project": "projectNumber",
  "--owner": "owner",
};

export function parseBootstrapArgs(argv = []) {
  const options = {
    manifestPath: "configs/portfolio.json",
    repoFilter: "",
    projectNumber: "",
    owner: "",
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    const eqIdx = token.indexOf("=");
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const key = VALUE_FLAGS[flag];
    if (!key) {
      throw new Error(`Unknown CLI argument: "${token}".`);
    }
    if (eqIdx >= 0) {
      options[key] = token.slice(eqIdx + 1);
    } else {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for CLI flag "${flag}".`);
      }
      i += 1;
      options[key] = argv[i];
    }
  }

  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const options = parseBootstrapArgs(process.argv.slice(2));
  const result = bootstrapPortfolio(options);
  if (result.projectCheck && !result.projectCheck.ok) {
    process.exitCode = 1;
  }
}
