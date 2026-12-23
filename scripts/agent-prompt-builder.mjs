import fs from "node:fs";
import path from "node:path";
import { globToRegExp, toPosix } from "../src/check/glob.mjs";

export const DEFAULT_PROTECTED_GLOBS = Object.freeze([".github/workflows/**", ".githooks/**"]);

export const AUTOMERGE_ELIGIBLE_LABELS = Object.freeze([
  "chore",
  "drift",
  "docs",
  "agent-automerge",
]);

export const SENSITIVE_PATH_RULES = Object.freeze([
  Object.freeze({ id: "schema", pattern: /schema/i, flag: "Modifies schema definitions" }),
  Object.freeze({ id: "migration", pattern: /migration/i, flag: "Modifies database migrations" }),
  Object.freeze({
    id: "drizzle",
    pattern: /drizzle/i,
    flag: "Modifies Drizzle ORM configuration or schema",
  }),
  Object.freeze({
    id: "auth",
    pattern: /auth/i,
    flag: "Touches authentication or authorization paths",
  }),
  Object.freeze({ id: "billing", pattern: /billing/i, flag: "Touches billing or payment paths" }),
  Object.freeze({
    id: "wrangler",
    pattern: /wrangler/i,
    flag: "Modifies Cloudflare Wrangler configuration",
  }),
  Object.freeze({
    id: "dockerfile",
    pattern: /dockerfile/i,
    flag: "Modifies Docker container configuration",
  }),
  Object.freeze({
    id: "github",
    pattern: /(^|\/)\.github\//i,
    flag: "Modifies GitHub automation or workflow files",
  }),
  Object.freeze({
    id: "enable-rls",
    pattern: /enable-rls/i,
    flag: "Modifies Row-Level Security (RLS) configuration",
  }),
  Object.freeze({
    id: "secrets",
    pattern: /secrets/i,
    flag: "Touches secrets configuration or handling",
  }),
]);

const SCOPE_HEADING_RE = /^##\s+Scope\s*&\s*File\s+Boundaries\s*$/i;
const ANY_H2_RE = /^##\s+/;
const OUT_OF_SCOPE_RE =
  /^(?:###\s+)?(?:\*\*|__)?Out\s+of\s+scope\s*\(do\s+not\s+modify\)\s*:?(?:\*\*|__)?\s*:?\s*(.*)$/i;
const BULLET_RE = /^\s*[-*]\s+(.*)$/;
const SUBSECTION_STOP_RE =
  /^(?:###\s+|(?:\*\*|__)?(?:In\s+scope|Acceptance|Verification|Notes)\b)/i;

export function normalizeLabelNames(labels = []) {
  if (!Array.isArray(labels)) return [];
  const names = [];
  for (const item of labels) {
    const raw = typeof item === "string" ? item : item?.name;
    const normalized = String(raw ?? "")
      .trim()
      .toLowerCase();
    if (normalized) names.push(normalized);
  }
  return [...new Set(names)];
}

export function normalizeScopePath(rawPath) {
  const cleaned = toPosix(String(rawPath ?? "").trim())
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/[,:;]+$/, "");
  if (!cleaned || /^(?:none|n\/a|na)$/i.test(cleaned)) return "";
  return cleaned.endsWith("/") ? `${cleaned}**` : cleaned;
}

function extractPathsFromBullet(text) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const leadingBacktick = /^`([^`]+)`(?:\s*,\s*`([^`]+)`)*/.exec(trimmed);
  if (leadingBacktick) {
    const paths = [];
    for (const match of leadingBacktick[0].matchAll(/`([^`]+)`/g)) {
      const normalized = normalizeScopePath(match[1]);
      if (normalized) paths.push(normalized);
    }
    return paths;
  }
  const plainCandidate = trimmed.split(/\s+(?:—|--|-|\(|:)\s+/)[0].split(/\s+/)[0];
  const normalized = normalizeScopePath(plainCandidate);
  return normalized ? [normalized] : [];
}

function sliceScopeSection(lines) {
  const start = lines.findIndex((line) => SCOPE_HEADING_RE.test(line.trim()));
  if (start === -1) return [];
  const section = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (ANY_H2_RE.test(lines[i].trim())) break;
    section.push(lines[i]);
  }
  return section;
}

export function parseOutOfScopePaths(issueBody = "") {
  const section = sliceScopeSection(String(issueBody ?? "").split(/\r?\n/));
  if (section.length === 0) return [];
  const results = [];
  let inOutOfScope = false;

  for (const line of section) {
    const trimmed = line.trim();
    if (!inOutOfScope) {
      const headerMatch = OUT_OF_SCOPE_RE.exec(trimmed);
      if (headerMatch) {
        inOutOfScope = true;
        if (headerMatch[1]) results.push(...extractPathsFromBullet(headerMatch[1]));
      }
      continue;
    }
    if (!trimmed) continue;
    if (SUBSECTION_STOP_RE.test(trimmed)) break;
    const bulletMatch = BULLET_RE.exec(line);
    if (!bulletMatch) break;
    results.push(...extractPathsFromBullet(bulletMatch[1]));
  }
  return [...new Set(results)];
}

export function mergeForbiddenGlobs(
  parsedPaths = [],
  defaults = DEFAULT_PROTECTED_GLOBS,
  extra = []
) {
  const merged = [];
  for (const candidate of [...defaults, ...parsedPaths, ...extra]) {
    const normalized = normalizeScopePath(candidate);
    if (normalized && !merged.includes(normalized)) merged.push(normalized);
  }
  return merged;
}

function matchesForbiddenRule(relPath, pattern) {
  const normalized = toPosix(pattern).replace(/^\.\//, "");
  if (!normalized) return false;
  const effective = normalized.endsWith("/") ? `${normalized}**` : normalized;
  if (globToRegExp(effective).test(relPath)) return true;
  return !/[*?{]/.test(normalized) && relPath.startsWith(`${normalized.replace(/\/$/, "")}/`);
}

export function checkForbiddenPaths(changedFiles = [], forbiddenGlobs = DEFAULT_PROTECTED_GLOBS) {
  const violations = new Set();
  for (const rawPath of changedFiles) {
    const rel = toPosix(rawPath).replace(/^\.\//, "");
    if (rel && forbiddenGlobs.some((pattern) => matchesForbiddenRule(rel, pattern))) {
      violations.add(rel);
    }
  }
  const sorted = [...violations].sort();
  return { ok: sorted.length === 0, violations: sorted };
}

function readOptionalFile(filePath, maxChars) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return "";
  const content = fs.readFileSync(filePath, "utf8").trim();
  return content.length <= maxChars
    ? content
    : `${content.slice(0, maxChars)}\n\n[Truncated to ${maxChars} characters]`;
}

export function readRepoContext(repoDir, { maxCharsPerFile = 12000 } = {}) {
  const resolved = path.resolve(repoDir);
  return {
    agentsMd: readOptionalFile(path.join(resolved, "AGENTS.md"), maxCharsPerFile),
    architectureMd: readOptionalFile(path.join(resolved, "ARCHITECTURE.md"), maxCharsPerFile),
  };
}

export function slugifyTitle(title = "", maxLength = 40) {
  const slug = String(title ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/, "");
  return slug || "task";
}

export function buildExecutionPrompt({
  repoDir = process.cwd(),
  issue = {},
  verifyCommand = "npm run verify",
  workingDirectory = ".",
  forbiddenGlobs = [],
  agentsMd,
  architectureMd,
} = {}) {
  const repoContext =
    agentsMd !== undefined || architectureMd !== undefined
      ? { agentsMd: agentsMd ?? "", architectureMd: architectureMd ?? "" }
      : readRepoContext(repoDir);

  const outOfScope = parseOutOfScopePaths(issue.body ?? "");
  const mergedForbidden = mergeForbiddenGlobs(outOfScope, DEFAULT_PROTECTED_GLOBS, forbiddenGlobs);
  const labelNames = normalizeLabelNames(issue.labels);

  const sections = [
    "You are an autonomous software engineer executing inside a CI runner for a GitHub repository.",
    `Issue #${issue.number ?? "unknown"}: ${issue.title ?? "(untitled)"}`,
  ];
  if (labelNames.length > 0) sections.push(`Labels: ${labelNames.join(", ")}`);
  sections.push(
    "",
    "## Issue Specification",
    String(issue.body ?? "(No issue body provided.)").trim()
  );
  if (repoContext.agentsMd) {
    sections.push("", "## Repository Standards (AGENTS.md)", repoContext.agentsMd);
  }
  if (repoContext.architectureMd) {
    sections.push("", "## Repository Architecture (ARCHITECTURE.md)", repoContext.architectureMd);
  }

  sections.push(
    "",
    "## Hard File Boundaries (Out of Scope — DO NOT MODIFY)",
    "Do not create, edit, rename, or delete any file matching these paths or globs:",
    ...mergedForbidden.map((glob) => `- \`${glob}\``),
    "",
    "## Execution Requirements",
    "- Strictly follow all invariants in AGENTS.md and ARCHITECTURE.md.",
    "- Stay strictly within scope and leave all Out of Scope paths completely untouched.",
    "- Add or update automated unit tests covering your changes.",
    `- Run and pass the repository verification command (\`${verifyCommand}\`) in working directory \`${workingDirectory}\`.`,
    "- Leave the repository clean with no temporary files or unrelated edits."
  );

  return {
    prompt: sections.join("\n"),
    forbiddenGlobs: mergedForbidden,
    outOfScope,
    agentsMdLoaded: Boolean(repoContext.agentsMd),
    architectureMdLoaded: Boolean(repoContext.architectureMd),
  };
}

export function tailLines(text, maxLines = 120) {
  const lines = String(text ?? "").split(/\r?\n/);
  return lines.length <= maxLines
    ? lines.join("\n")
    : lines.slice(lines.length - maxLines).join("\n");
}

export function buildRepairPrompt({
  verifyCommand,
  verifyOutput,
  forbiddenGlobs = DEFAULT_PROTECTED_GLOBS,
  attempt = 1,
  maxRetries = 2,
  maxTailLines = 120,
}) {
  return [
    `Verification failed on repair attempt ${attempt}/${maxRetries}.`,
    `Command: \`${verifyCommand}\``,
    "",
    `Last ${maxTailLines} lines of verification output:`,
    "```text",
    tailLines(verifyOutput, maxTailLines),
    "```",
    "",
    "Fix the root cause in place without weakening tests or standards.",
    "Reminder — do NOT modify any of these Out of Scope paths:",
    ...forbiddenGlobs.map((glob) => `- \`${glob}\``),
    `Re-run \`${verifyCommand}\` and ensure all checks pass.`,
  ].join("\n");
}

export function detectRiskFlags(changedFiles = []) {
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) return [];
  const normalized = changedFiles.map((file) => toPosix(file).replace(/^\.\//, ""));
  const flags = [];
  for (const rule of SENSITIVE_PATH_RULES) {
    const matches = normalized.filter((file) => rule.pattern.test(file));
    if (matches.length === 0) continue;
    const preview = matches.slice(0, 3).join(", ");
    const suffix = matches.length > 3 ? `, +${matches.length - 3} more` : "";
    flags.push(`${rule.flag} (${preview}${suffix})`);
  }
  return flags;
}

export function classifyAutoMergeSafety({
  labels = [],
  changedFiles = [],
  allowAutomerge = false,
} = {}) {
  if (allowAutomerge !== true) return false;
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) return false;
  const normalizedLabels = normalizeLabelNames(labels);
  const hasEligibleLabel = normalizedLabels.some((label) =>
    AUTOMERGE_ELIGIBLE_LABELS.includes(label)
  );
  return hasEligibleLabel && detectRiskFlags(changedFiles).length === 0;
}

export function buildPrReviewPacket({
  issue = {},
  provider = "unknown",
  model = "",
  branch = "",
  verifyCommand = "",
  attempts = 1,
  changedFiles = [],
  riskFlags = [],
  automergeSafe = false,
  forbiddenGlobs = DEFAULT_PROTECTED_GLOBS,
} = {}) {
  const modelDisplay = model ? `${provider} (${model})` : provider;
  const lines = [
    issue.number ? `Closes #${issue.number}` : "",
    "",
    "## Automated Agent Review Packet",
    "",
    `- **Issue:** ${issue.number ? `#${issue.number} — ` : ""}${issue.title ?? "(untitled)"}`,
    `- **Provider:** \`${modelDisplay}\``,
    `- **Branch:** \`${branch}\``,
    `- **Verification:** \`${verifyCommand || "(none)"}\` passed (attempts: ${attempts})`,
    `- **Auto-merge safe:** ${automergeSafe ? "Yes (eligible low-risk change)" : "No (human review required)"}`,
    "",
    `### Changed Files (${changedFiles.length})`,
    ...(changedFiles.length > 0 ? changedFiles.map((file) => `- \`${file}\``) : ["- _(none)_"]),
    "",
    "### Risk Flags",
    ...(riskFlags.length > 0
      ? riskFlags.map((flag) => `- ⚠️ ${flag}`)
      : ["- None detected across sensitive path patterns."]),
    "",
    "### Enforced Out-of-Scope Boundaries",
    ...forbiddenGlobs.map((glob) => `- \`${glob}\``),
  ];
  return `${lines.filter((line, idx) => !(idx === 0 && line === "")).join("\n")}\n`;
}
