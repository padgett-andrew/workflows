import fs from "node:fs";
import path from "node:path";
import { createIssue } from "./format.mjs";
import { compileGlobs, matchesAnyGlob, walkDir } from "./glob.mjs";

export function countLines(content) {
  if (content.length === 0) return 0;
  return content.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

function parseAllowlistEntry(entry) {
  if (typeof entry === "number") {
    return { maxLines: entry, expires: null, reason: null };
  }
  if (entry && typeof entry === "object" && typeof entry.maxLines === "number") {
    return {
      maxLines: entry.maxLines,
      expires: typeof entry.expires === "string" ? entry.expires : null,
      reason: typeof entry.reason === "string" ? entry.reason : null,
    };
  }
  return null;
}

function isExpired(isoDate, now) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return false;
  return isoDate < now.toISOString().slice(0, 10);
}

function collectCandidateFiles(cwd, config) {
  const roots = config.roots ?? ["src", "scripts"];
  const extensions = new Set(
    (config.extensions ?? []).map((e) => (e.startsWith(".") ? e : `.${e}`))
  );
  const excludeGlobs = compileGlobs(config.exclude ?? []);
  const excludePrefixes = (config.excludePrefixes ?? []).filter(Boolean);
  const excludeSuffixes = (config.excludeSuffixes ?? []).filter(Boolean);

  const isExcluded = (rel) =>
    !extensions.has(path.extname(rel)) ||
    matchesAnyGlob(rel, excludeGlobs) ||
    excludePrefixes.some((p) => rel === p || rel.startsWith(p)) ||
    excludeSuffixes.some((s) => rel.endsWith(s));

  const seen = new Map();
  for (const root of roots) {
    const absRoot = path.resolve(cwd, root);
    if (!fs.existsSync(absRoot)) continue;
    for (const file of walkDir(absRoot, cwd)) {
      if (!seen.has(file.rel) && !isExcluded(file.rel)) {
        seen.set(file.rel, file);
      }
    }
  }
  return [...seen.values()].sort((a, b) => a.rel.localeCompare(b.rel));
}

function evaluateAllowlistedFile(rel, lines, allow, limits, now) {
  if (lines > allow.maxLines) {
    return createIssue({
      ruleId: "FILE_SIZE_ALLOWLIST_EXCEEDED",
      severity: "error",
      file: rel,
      line: lines,
      what: `File is ${lines} lines (ratchet allowlist cap: ${allow.maxLines})`,
      why: "Legacy allowlisted files must shrink over time and never grow past their ratchet cap",
      fix: `Extract logic out of ${rel} until it is <= ${allow.maxLines} lines (target <= ${limits.targetLimit}).`,
    });
  }
  if (lines <= limits.hardLimit) {
    return createIssue({
      ruleId: "FILE_SIZE_ALLOWLIST_STALE",
      severity: "warn",
      file: rel,
      line: 1,
      what: `File is ${lines} lines (now within ${limits.hardLimit}-line ceiling) but still listed in standards.json allowlist`,
      why: "Stale allowlist entries weaken the size ratchet",
      fix: `Remove "${rel}" from standards.json sizes.allowlist.`,
    });
  }
  if (isExpired(allow.expires, now)) {
    return createIssue({
      ruleId: "FILE_SIZE_ALLOWLIST_EXPIRED",
      severity: "warn",
      file: rel,
      line: lines,
      what: `File is ${lines} lines and its allowlist expiration (${allow.expires}) has passed`,
      why: "Expired ratchet entries indicate overdue structural decomposition",
      fix: `Split ${rel} into focused modules <= ${limits.targetLimit} lines and remove it from standards.json.`,
    });
  }
  return null;
}

function evaluateStandardFile(rel, lines, limits) {
  if (lines > limits.hardLimit) {
    return createIssue({
      ruleId: "FILE_SIZE_CEILING",
      severity: "error",
      file: rel,
      line: lines,
      what: `File is ${lines} lines (hard ceiling: ${limits.hardLimit})`,
      why: "Oversized files accumulate mixed responsibilities and degrade human and AI comprehension",
      fix: `Split ${rel} into focused single-responsibility modules <= ${limits.targetLimit} lines.`,
    });
  }
  if (lines > limits.targetLimit) {
    return createIssue({
      ruleId: "FILE_SIZE_TARGET",
      severity: "warn",
      file: rel,
      line: lines,
      what: `File is ${lines} lines (soft target: <= ${limits.targetLimit}, hard ceiling: ${limits.hardLimit})`,
      why: "Files approaching 500 lines become harder to test and navigate cleanly",
      fix: `Consider extracting a cohesive helper module from ${rel} before it reaches ${limits.hardLimit} lines.`,
    });
  }
  return null;
}

export function parsePositiveInt(value, label) {
  if (typeof value === "number") {
    if (Number.isInteger(value) && value > 0) return value;
    throw new Error(`Invalid ${label}: "${value}" (expected a positive integer).`);
  }
  const str = String(value ?? "").trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid ${label}: "${value}" (expected a positive integer).`);
  }
  const parsed = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${label}: "${value}" (expected a positive integer).`);
  }
  return parsed;
}

export function checkSizes(cwd, config, { now = new Date() } = {}) {
  const limits = {
    targetLimit: parsePositiveInt(config.targetLimit ?? 400, "targetLimit"),
    hardLimit: parsePositiveInt(config.hardLimit ?? 500, "hardLimit"),
  };
  const allowlist = config.allowlist ?? {};
  const files = collectCandidateFiles(cwd, config);
  const issues = [];

  for (const { abs, rel } of files) {
    const lines = countLines(fs.readFileSync(abs, "utf8"));
    const allow = parseAllowlistEntry(allowlist[rel]);
    const issue = allow
      ? evaluateAllowlistedFile(rel, lines, allow, limits, now)
      : evaluateStandardFile(rel, lines, limits);
    if (issue) issues.push(issue);
  }

  return { name: "sizes", checkedCount: files.length, issues };
}
