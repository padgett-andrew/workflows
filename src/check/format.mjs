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

export const DEFAULT_WARNING_COLLAPSE_LIMIT = 5;

function formatDisplayLine(issue, { isGha, useColor }) {
  if (isGha) return formatGithubAnnotation(issue);
  const plain = formatIssue(issue);
  if (!useColor) return plain;
  const color = issue.severity === "error" ? "\u001b[31m" : "\u001b[33m";
  return plain.replace(/^\[([^\]]+)\]/, `${color}[$1]\u001b[0m`);
}

function groupWarningsByRule(warnings) {
  const grouped = new Map();
  for (const issue of warnings) {
    const list = grouped.get(issue.ruleId);
    if (list) list.push(issue);
    else grouped.set(issue.ruleId, [issue]);
  }
  return grouped;
}

export function formatIssuesForDisplay(
  issues,
  {
    isGha = false,
    collapseWarnings = true,
    maxWarningsPerRule = DEFAULT_WARNING_COLLAPSE_LIMIT,
    useColor = false,
  } = {}
) {
  const errors = [];
  const rawWarnings = [];
  for (const issue of issues) {
    if (issue.severity === "error") {
      errors.push(formatDisplayLine(issue, { isGha, useColor }));
    } else {
      rawWarnings.push(issue);
    }
  }

  if (!collapseWarnings) {
    return {
      errors,
      warnings: rawWarnings.map((issue) => formatDisplayLine(issue, { isGha, useColor })),
    };
  }

  const warnings = [];
  for (const [ruleId, group] of groupWarningsByRule(rawWarnings)) {
    const visible = group.slice(0, maxWarningsPerRule);
    for (const issue of visible) {
      warnings.push(formatDisplayLine(issue, { isGha, useColor }));
    }
    const hidden = group.length - visible.length;
    if (hidden > 0) {
      const note = `... and ${hidden} more [${ruleId}] warning(s) (re-run with --verbose or --strict to list all)`;
      warnings.push(isGha ? `::notice::${note}` : useColor ? `\u001b[2m${note}\u001b[0m` : note);
    }
  }

  return { errors, warnings };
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
