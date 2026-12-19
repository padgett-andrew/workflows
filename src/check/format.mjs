import { toPosix } from "./glob.mjs";

/**
 * Self-remediating diagnostic formatting shared across all padgett-check rules.
 * Format: [RULE_ID] path:line — What violated -> Why it matters -> Exact fix
 */

export function createIssue({ ruleId, severity = "error", file, line = 1, what, why, fix }) {
  return {
    ruleId,
    severity,
    file: toPosix(file),
    line: Number.isInteger(line) && line > 0 ? line : 1,
    what,
    why,
    fix,
  };
}

export function formatIssue(issue) {
  return `[${issue.ruleId}] ${issue.file}:${issue.line} — ${issue.what} -> ${issue.why} -> ${issue.fix}`;
}

function escapeAnnotationData(value) {
  return String(value).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

function escapeAnnotationProperty(value) {
  return escapeAnnotationData(value).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

export function formatGithubAnnotation(issue) {
  const level = issue.severity === "error" ? "error" : "warning";
  const file = escapeAnnotationProperty(issue.file);
  const msg = escapeAnnotationData(formatIssue(issue));
  return `::${level} file=${file},line=${issue.line}::${msg}`;
}

export function summarizeResults(results, { strict = false } = {}) {
  const issues = results.flatMap((r) => r.issues);
  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warn");
  return {
    ok: strict ? errors.length === 0 && warnings.length === 0 : errors.length === 0,
    errorCount: errors.length,
    warningCount: warnings.length,
    issues,
  };
}
