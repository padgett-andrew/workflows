#!/usr/bin/env node
/**
 * Syncs an issue or pull request to a user-level GitHub Project v2 and sets
 * its single-select "Status" column dynamically by name.
 *
 * Gracefully no-ops (exit 0 with ::notice::) when PROJECT_NUMBER or
 * GH_TOKEN/GITHUB_TOKEN is not configured.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const PROJECT_STATUS_COLUMNS = Object.freeze([
  "Inbox",
  "Spec",
  "Ready for Agent",
  "In Progress",
  "In Review",
  "Done",
]);

export const PROJECT_QUERY = [
  "query($owner: String!, $number: Int!) {",
  "  user(login: $owner) {",
  "    projectV2(number: $number) {",
  "      id title",
  "      fields(first: 50) {",
  "        nodes { ... on ProjectV2SingleSelectField { id name options { id name } } }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

export const ITEM_NODE_QUERY = [
  "query($repoOwner: String!, $repoName: String!, $itemNumber: Int!) {",
  "  repository(owner: $repoOwner, name: $repoName) {",
  "    issueOrPullRequest(number: $itemNumber) {",
  "      ... on Issue { id __typename }",
  "      ... on PullRequest { id __typename }",
  "    }",
  "  }",
  "}",
].join("\n");

export const ADD_PROJECT_ITEM_MUTATION = [
  "mutation($projectId: ID!, $contentId: ID!) {",
  "  addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) { item { id } }",
  "}",
].join("\n");

export const UPDATE_PROJECT_ITEM_FIELD_MUTATION = [
  "mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {",
  "  updateProjectV2ItemFieldValue(input: {",
  "    projectId: $projectId, itemId: $itemId, fieldId: $fieldId,",
  "    value: { singleSelectOptionId: $optionId }",
  "  }) { projectV2Item { id } }",
  "}",
].join("\n");

export function defaultGraphqlClient(query, variables = {}) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [key, value] of Object.entries(variables)) {
    if (value === undefined || value === null) continue;
    const flag = typeof value === "number" || typeof value === "boolean" ? "-F" : "-f";
    args.push(flag, `${key}=${value}`);
  }
  const stdout = execFileSync("gh", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed = JSON.parse(stdout);
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    const messages = parsed.errors.map((e) => e.message).join("; ");
    throw new Error(`GitHub GraphQL error: ${messages}`);
  }
  return parsed.data;
}

function normalizeLabelSet(labels = []) {
  const set = new Set();
  for (const entry of labels ?? []) {
    const raw = typeof entry === "string" ? entry : entry?.name;
    if (typeof raw === "string" && raw.trim()) {
      set.add(raw.trim().toLowerCase());
    }
  }
  return set;
}

function resolveIssueStatus(action, state, labelSet) {
  if (action === "closed" || state === "closed") return "Done";
  if (labelSet.has("agent-review")) return "In Review";
  if (labelSet.has("agent-in-progress")) return "In Progress";
  if (labelSet.has("ready-for-agent")) return "Ready for Agent";
  if (labelSet.has("spec")) return "Spec";
  const inboxActions = new Set(["", "opened", "reopened", "labeled", "unlabeled", "edited"]);
  return inboxActions.has(action) ? "Inbox" : null;
}

function resolvePullRequestStatus(action, merged, draft, labelSet) {
  if (action === "closed") return merged ? "Done" : null;
  if (action === "converted_to_draft") return "In Progress";
  if (action === "ready_for_review") return "In Review";
  if (draft) return "In Progress";
  if (labelSet.has("agent-review")) return "In Review";
  if (labelSet.has("agent-in-progress")) return "In Progress";
  const reviewActions = new Set(["", "opened", "reopened", "synchronize", "labeled", "unlabeled"]);
  return reviewActions.has(action) ? "In Review" : null;
}

function resolveReviewStatus(action, reviewState) {
  if (action && action !== "submitted") return null;
  const state = String(reviewState ?? "")
    .trim()
    .toLowerCase();
  if (state === "changes_requested") return "In Progress";
  if (state === "approved" || state === "commented") return "In Review";
  return null;
}

export function resolveTargetStatusFromEvent(event = {}) {
  const eventName = String(event.eventName ?? "")
    .trim()
    .toLowerCase();
  const action = String(event.action ?? "")
    .trim()
    .toLowerCase();
  const state = String(event.state ?? "")
    .trim()
    .toLowerCase();
  const labelSet = normalizeLabelSet(event.labels);

  if (eventName === "issues") {
    return resolveIssueStatus(action, state, labelSet);
  }
  if (eventName === "pull_request" || eventName === "pull_request_target") {
    return resolvePullRequestStatus(action, Boolean(event.merged), Boolean(event.draft), labelSet);
  }
  if (eventName === "pull_request_review") {
    return resolveReviewStatus(action, event.reviewState);
  }
  return null;
}

export function findStatusFieldAndOption(projectOrFields, targetStatus) {
  const fields = Array.isArray(projectOrFields)
    ? projectOrFields
    : (projectOrFields?.fields?.nodes ?? []);
  const statusField = fields.find(
    (field) =>
      field &&
      typeof field.name === "string" &&
      field.name.trim().toLowerCase() === "status" &&
      Array.isArray(field.options)
  );
  if (!statusField) {
    return {
      ok: false,
      reason: "missing_status_field",
      availableOptions: [],
      message: `Project is missing a single-select "Status" field. Expected canonical columns: ${PROJECT_STATUS_COLUMNS.join(", ")}.`,
    };
  }

  const availableOptions = statusField.options.map((opt) => opt.name);
  const desired = String(targetStatus ?? "").trim();
  const desiredLower = desired.toLowerCase();
  const matched =
    statusField.options.find((opt) => opt.name === desired) ??
    statusField.options.find(
      (opt) =>
        String(opt.name ?? "")
          .trim()
          .toLowerCase() === desiredLower
    );

  if (!matched) {
    const existing = availableOptions.length > 0 ? availableOptions.join(", ") : "(none)";
    return {
      ok: false,
      reason: "missing_status_option",
      fieldId: statusField.id,
      fieldName: statusField.name,
      missingOption: desired,
      availableOptions,
      message: `Status column "${desired}" not found on project. Available options: ${existing}. Expected canonical columns: ${PROJECT_STATUS_COLUMNS.join(", ")}.`,
    };
  }

  return {
    ok: true,
    fieldId: statusField.id,
    fieldName: statusField.name,
    optionId: matched.id,
    optionName: matched.name,
    availableOptions,
  };
}

function parsePositiveInteger(value, label) {
  const str = String(value ?? "").trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid ${label}: "${value}" (expected a positive integer).`);
  }
  const num = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`Invalid ${label}: "${value}" (expected a positive integer).`);
  }
  return num;
}

function normalizeItemKind(kind) {
  const lower = String(kind || "issue")
    .trim()
    .toLowerCase();
  if (lower === "issue") return "issue";
  if (lower === "pr" || lower === "pull_request" || lower === "pull-request") {
    return "pull_request";
  }
  throw new Error(`Invalid item kind: "${kind}" (expected "issue" or "pull_request").`);
}

export function parseRepoSlug(repo, defaultOwner) {
  const trimmed = String(repo ?? "").trim();
  if (!trimmed) {
    throw new Error("Missing target repository (set TARGET_REPO or --repo).");
  }
  if (!trimmed.includes("/")) {
    return { repoOwner: defaultOwner, repoName: trimmed };
  }
  const parts = trimmed.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid repository slug "${repo}" (expected "owner/repo" or "repo").`);
  }
  return { repoOwner: parts[0], repoName: parts[1] };
}

export function syncProjectItemStatus(options, deps = {}) {
  const graphql = deps.graphql ?? defaultGraphqlClient;
  const log = deps.log ?? console.log;

  const rawProject = String(options?.projectNumber ?? "").trim();
  if (!rawProject) {
    log("::notice::Skipping GitHub Project sync: PROJECT_NUMBER is not configured.");
    return { synced: false, skipped: true, reason: "missing_project_number" };
  }
  if (options.token !== undefined && !String(options.token).trim()) {
    log("::notice::Skipping GitHub Project sync: GH_TOKEN/GITHUB_TOKEN is not configured.");
    return { synced: false, skipped: true, reason: "missing_token" };
  }

  const owner = String(options.owner || "padgett-andrew").trim();
  const projectNumber = parsePositiveInteger(rawProject, "PROJECT_NUMBER");
  const itemNumber = parsePositiveInteger(options.itemNumber, "ITEM_NUMBER");
  const itemKind = normalizeItemKind(options.itemKind);
  const targetStatus = String(options.targetStatus ?? "").trim();
  if (!targetStatus) {
    throw new Error("Missing target status (set TARGET_STATUS or --status).");
  }
  const { repoOwner, repoName } = parseRepoSlug(options.repo, owner);

  const projectData = graphql(PROJECT_QUERY, { owner, number: projectNumber });
  const project = projectData?.user?.projectV2;
  if (!project?.id) {
    throw new Error(`User GitHub Project v2 #${projectNumber} not found for "${owner}".`);
  }

  const statusMatch = findStatusFieldAndOption(project, targetStatus);
  if (!statusMatch.ok) {
    throw new Error(statusMatch.message);
  }

  const itemData = graphql(ITEM_NODE_QUERY, { repoOwner, repoName, itemNumber });
  const contentNode = itemData?.repository?.issueOrPullRequest;
  if (!contentNode?.id) {
    throw new Error(`Could not find ${itemKind} #${itemNumber} in ${repoOwner}/${repoName}.`);
  }

  const addData = graphql(ADD_PROJECT_ITEM_MUTATION, {
    projectId: project.id,
    contentId: contentNode.id,
  });
  const projectItemId = addData?.addProjectV2ItemById?.item?.id;
  if (!projectItemId) {
    throw new Error(
      `Failed to add ${repoOwner}/${repoName}#${itemNumber} to project #${projectNumber}.`
    );
  }

  graphql(UPDATE_PROJECT_ITEM_FIELD_MUTATION, {
    projectId: project.id,
    itemId: projectItemId,
    fieldId: statusMatch.fieldId,
    optionId: statusMatch.optionId,
  });

  log(
    `Synced ${repoOwner}/${repoName}#${itemNumber} (${itemKind}) to "${statusMatch.optionName}" on ${owner} Project #${projectNumber}.`
  );
  return {
    synced: true,
    skipped: false,
    owner,
    projectNumber,
    projectId: project.id,
    projectTitle: project.title ?? "",
    projectItemId,
    contentId: contentNode.id,
    fieldId: statusMatch.fieldId,
    optionId: statusMatch.optionId,
    status: statusMatch.optionName,
    repo: `${repoOwner}/${repoName}`,
    itemNumber,
    itemKind,
  };
}

const FLAG_MAP = {
  "--owner": "owner",
  "--project": "projectNumber",
  "--repo": "repo",
  "--number": "itemNumber",
  "--status": "targetStatus",
  "--kind": "itemKind",
};

export function parseSyncCliArgs(argv = [], env = {}) {
  const options = {
    owner: env.PROJECT_OWNER || "padgett-andrew",
    projectNumber: env.PROJECT_NUMBER ?? "",
    repo: env.TARGET_REPO || env.GITHUB_REPOSITORY || "",
    itemNumber: env.ITEM_NUMBER ?? "",
    targetStatus: env.TARGET_STATUS ?? "",
    itemKind: env.ITEM_KIND || "issue",
    token: env.GH_TOKEN || env.GITHUB_TOKEN || "",
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const eqIdx = token.indexOf("=");
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const key = FLAG_MAP[flag];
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
  const options = parseSyncCliArgs(process.argv.slice(2), process.env);
  syncProjectItemStatus(options);
}
