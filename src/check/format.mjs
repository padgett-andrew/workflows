/**
 * Self-remediating diagnostic formatting shared across all padgett-check rules.
 * Format: [RULE_ID] path:line — What violated -> Why it matters -> Exact fix
 */

export function createIssue({ ruleId, severity = "error", file, line = 1, what, why, fix }) {
  return {
    ruleId,
    severity,
    file: String(file).replaceAll("\\", "/"),
    line: Number.isInteger(line) && line > 0 ? line : 1,
    what,
    why,
    fix,
  };
}

export function formatIssue(issue) {
  return `[${issue.ruleId}] ${issue.file}:${issue.line} — ${issue.what} -> ${issue.why} -> ${issue.fix}`;
}

function escapeAnnotation(value) {
  return String(value).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

export function formatGithubAnnotation(issue) {
  const level = issue.severity === "error" ? "error" : "warning";
  const file = escapeAnnotation(issue.file);
  const msg = escapeAnnotation(formatIssue(issue));
  return `::${level} file=${file},line=${issue.line}::${msg}`;
}

export function summarizeResults(results) {
  const issues = results.flatMap((r) => r.issues);
  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warn");
  return {
    ok: errors.length === 0,
    errorCount: errors.length,
    warningCount: warnings.length,
    issues,
  };
}
