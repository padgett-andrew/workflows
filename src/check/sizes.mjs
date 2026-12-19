import fs from "node:fs";
import path from "node:path";
import { isValidIsoDate } from "./config.mjs";
import { createIssue } from "./format.mjs";
import { compileGlobs, matchesAnyGlob, toPosix, walkDir } from "./glob.mjs";

export function countLines(content) {
  if (content.length === 0) return 0;
  return content.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

function normalizeRelPath(value) {
  return toPosix(value).replace(/^\.\//, "").replace(/\/+$/, "");
}

function parseAllowlistMap(rawAllowlist, issues) {
  const map = new Map();
  if (!rawAllowlist || typeof rawAllowlist !== "object" || Array.isArray(rawAllowlist)) {
    return map;
  }

  for (const [rawKey, entry] of Object.entries(rawAllowlist)) {
    const key = normalizeRelPath(rawKey);
    if (typeof entry === "number" && Number.isInteger(entry) && entry > 0) {
      map.set(key, { maxLines: entry, expires: null, reason: null });
      continue;
    }
    if (
      entry &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      typeof entry.maxLines === "number" &&
      Number.isInteger(entry.maxLines) &&
      entry.maxLines > 0
    ) {
      if (entry.expires !== undefined && !isValidIsoDate(entry.expires)) {
        issues.push(
          createIssue({
            ruleId: "FILE_SIZE_ALLOWLIST_INVALID",
            severity: "error",
            file: "standards.json",
            line: 1,
            what: `Invalid expiration date "${entry.expires}" on allowlist entry "${key}"`,
            why: "Malformed allowlist expiration dates silently prevent overdue debt warnings",
            fix: `Set a valid YYYY-MM-DD date for sizes.allowlist["${key}"].expires in standards.json.`,
          })
        );
        continue;
      }
      map.set(key, {
        maxLines: entry.maxLines,
        expires: typeof entry.expires === "string" ? entry.expires : null,
        reason: typeof entry.reason === "string" ? entry.reason : null,
      });
      continue;
    }

    issues.push(
      createIssue({
        ruleId: "FILE_SIZE_ALLOWLIST_INVALID",
        severity: "error",
        file: "standards.json",
        line: 1,
        what: `Malformed allowlist entry for "${key}"`,
        why: "Invalid allowlist entries cannot enforce a deterministic line-count ratchet",
        fix: `Set sizes.allowlist["${key}"] to a positive integer or { "maxLines": <n>, "expires": "YYYY-MM-DD" }.`,
      })
    );
  }

  return map;
}

function isExpired(isoDate, now) {
  if (!isoDate || !isValidIsoDate(isoDate)) return false;
  return isoDate < now.toISOString().slice(0, 10);
}

function matchesPrefix(rel, prefix) {
  const norm = normalizeRelPath(prefix);
  if (!norm) return false;
  return rel === norm || rel.startsWith(`${norm}/`);
}

function collectCandidateFiles(cwd, config, explicitRoots, issues) {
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
    excludePrefixes.some((p) => matchesPrefix(rel, p)) ||
    excludeSuffixes.some((s) => rel.endsWith(s));

  const seen = new Map();
  for (const root of roots) {
    const absRoot = path.resolve(cwd, root);
    if (!fs.existsSync(absRoot)) {
      if (explicitRoots) {
        issues.push(
          createIssue({
            ruleId: "FILE_SIZE_MISSING_ROOT",
            severity: "error",
            file: toPosix(root),
            line: 1,
            what: `Configured size-check root "${root}" does not exist`,
            why: "A misspelled or removed root silently skips file-size enforcement",
            fix: `Update sizes.roots (or --roots) to point to existing directories.`,
          })
        );
      }
      continue;
    }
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
      why: "Files approaching the line ceiling become harder to test and navigate cleanly",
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

export function checkSizes(cwd, config, { now = new Date(), explicitRoots = false } = {}) {
  const limits = {
    targetLimit: parsePositiveInt(config.targetLimit ?? 400, "targetLimit"),
    hardLimit: parsePositiveInt(config.hardLimit ?? 500, "hardLimit"),
  };
  if (limits.targetLimit > limits.hardLimit) {
    throw new Error(
      `Invalid size limits: targetLimit (${limits.targetLimit}) must be <= hardLimit (${limits.hardLimit}).`
    );
  }

  const issues = [];
  const allowlist = parseAllowlistMap(config.allowlist, issues);
  const files = collectCandidateFiles(cwd, config, explicitRoots, issues);
  const matchedAllowlistKeys = new Set();

  for (const { abs, rel } of files) {
    const lines = countLines(fs.readFileSync(abs, "utf8"));
    const allow = allowlist.get(rel);
    if (allow) matchedAllowlistKeys.add(rel);
    const issue = allow
      ? evaluateAllowlistedFile(rel, lines, allow, limits, now)
      : evaluateStandardFile(rel, lines, limits);
    if (issue) issues.push(issue);
  }

  for (const key of [...allowlist.keys()].sort()) {
    if (matchedAllowlistKeys.has(key)) continue;
    issues.push(
      createIssue({
        ruleId: "FILE_SIZE_ALLOWLIST_ORPHAN",
        severity: "warn",
        file: key,
        line: 1,
        what: `Allowlist entry "${key}" does not match any scanned source file`,
        why: "Orphaned allowlist entries linger after files are renamed, deleted, or excluded",
        fix: `Remove "${key}" from standards.json sizes.allowlist.`,
      })
    );
  }

  return { name: "sizes", checkedCount: files.length, issues };
}
