import fs from "node:fs";
import path from "node:path";
import { isValidIsoDate } from "./config.mjs";
import { createIssue } from "./format.mjs";
import { compileGlobs, matchesAnyGlob, toPosix, walkDir } from "./glob.mjs";
import { measureGrowth, resolveBaseRef } from "./size-growth.mjs";
import { countLines, measureFileLines } from "./size-metrics.mjs";

export { countLines };

function normalizeRelPath(value) {
  return toPosix(value).replace(/^\.\//, "").replace(/\/+$/, "");
}

function normalizeExt(value) {
  const lower = String(value ?? "").toLowerCase();
  return lower.startsWith(".") ? lower : `.${lower}`;
}

function parseAllowlistEntry(key, entry, issues) {
  if (typeof entry === "number" && Number.isInteger(entry) && entry > 0) {
    return { maxLines: entry, expires: null, reason: null, permanent: false };
  }
  const validObj =
    entry &&
    typeof entry === "object" &&
    !Array.isArray(entry) &&
    typeof entry.maxLines === "number" &&
    Number.isInteger(entry.maxLines) &&
    entry.maxLines > 0;
  if (!validObj) {
    issues.push(
      createIssue({
        ruleId: "FILE_SIZE_ALLOWLIST_INVALID",
        severity: "error",
        file: "standards.json",
        line: 1,
        what: `Malformed allowlist entry for "${key}"`,
        why: "Invalid allowlist entries cannot enforce a deterministic line-count ratchet",
        fix: `Set sizes.allowlist["${key}"] to a positive integer or { "maxLines": <n>, "expires": "YYYY-MM-DD" } (or { "maxLines": <n>, "permanent": true, "reason": "..." }).`,
      })
    );
    return null;
  }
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
    return null;
  }
  const permanent = entry.permanent === true;
  const reason = typeof entry.reason === "string" ? entry.reason.trim() : "";
  if (permanent && !reason) {
    issues.push(
      createIssue({
        ruleId: "FILE_SIZE_ALLOWLIST_INVALID",
        severity: "error",
        file: "standards.json",
        line: 1,
        what: `Permanent allowlist entry "${key}" is missing a non-empty reason`,
        why: "Permanent size exceptions must document why the file is legitimately cohesive (e.g. declarative schema or catalog)",
        fix: `Add a concise "reason" string to sizes.allowlist["${key}"] in standards.json.`,
      })
    );
    return null;
  }
  return {
    maxLines: entry.maxLines,
    expires: typeof entry.expires === "string" ? entry.expires : null,
    reason: reason || null,
    permanent,
  };
}

function parseAllowlistMap(rawAllowlist, issues) {
  const map = new Map();
  if (!rawAllowlist || typeof rawAllowlist !== "object" || Array.isArray(rawAllowlist)) {
    return map;
  }
  for (const [rawKey, entry] of Object.entries(rawAllowlist)) {
    const key = normalizeRelPath(rawKey);
    const parsed = parseAllowlistEntry(key, entry, issues);
    if (parsed) map.set(key, parsed);
  }
  return map;
}

function parseExtensionLimits(rawMap, baseLimits) {
  const map = new Map();
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return map;
  for (const [rawExt, entry] of Object.entries(rawMap)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const ext = normalizeExt(rawExt);
    const targetLimit =
      entry.targetLimit !== undefined
        ? parsePositiveInt(entry.targetLimit, `extensionLimits["${ext}"].targetLimit`)
        : baseLimits.targetLimit;
    const hardLimit =
      entry.hardLimit !== undefined
        ? parsePositiveInt(entry.hardLimit, `extensionLimits["${ext}"].hardLimit`)
        : baseLimits.hardLimit;
    if (targetLimit > hardLimit) {
      throw new Error(
        `Invalid size limits for ${ext}: targetLimit (${targetLimit}) must be <= hardLimit (${hardLimit}).`
      );
    }
    map.set(ext, { targetLimit, hardLimit });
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
  const extensions = new Set((config.extensions ?? []).map(normalizeExt));
  const excludeGlobs = compileGlobs(config.exclude ?? []);
  const excludePrefixes = (config.excludePrefixes ?? []).filter(Boolean);
  const excludeSuffixes = (config.excludeSuffixes ?? []).filter(Boolean);

  const isExcluded = (rel) =>
    !extensions.has(path.extname(rel).toLowerCase()) ||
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
            fix: "Update sizes.roots (or --roots) to point to existing directories.",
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

function evaluateAllowlistedFile(rel, lines, allow, limits, now, unit) {
  if (lines > allow.maxLines) {
    return createIssue({
      ruleId: "FILE_SIZE_ALLOWLIST_EXCEEDED",
      severity: "error",
      file: rel,
      line: lines,
      what: `File is ${lines} ${unit} lines (allowlist cap: ${allow.maxLines})`,
      why: allow.permanent
        ? "Even permanent cohesive exceptions enforce a safety ceiling to prevent unbounded append growth"
        : "Legacy allowlisted files must shrink over time and never grow past their ratchet cap",
      fix: `Extract a cohesive domain or layer boundary out of ${rel} until it is <= ${allow.maxLines} ${unit} lines.`,
    });
  }
  if (lines <= limits.hardLimit) {
    return createIssue({
      ruleId: "FILE_SIZE_ALLOWLIST_STALE",
      severity: "warn",
      file: rel,
      line: 1,
      what: `File is ${lines} ${unit} lines (now within ${limits.hardLimit}-line ceiling) but still listed in standards.json allowlist`,
      why: "Stale allowlist entries weaken the size ratchet",
      fix: `Remove "${rel}" from standards.json sizes.allowlist.`,
    });
  }
  if (!allow.permanent && isExpired(allow.expires, now)) {
    return createIssue({
      ruleId: "FILE_SIZE_ALLOWLIST_EXPIRED",
      severity: "warn",
      file: rel,
      line: lines,
      what: `File is ${lines} ${unit} lines and its allowlist expiration (${allow.expires}) has passed`,
      why: "Expired ratchet entries indicate overdue structural decomposition",
      fix: `Extract a cohesive module from ${rel} (or convert to a documented permanent entry if genuinely declarative) and update standards.json.`,
    });
  }
  return null;
}

function evaluateStandardFile(rel, lines, limits, growth, unit) {
  if (lines > limits.hardLimit) {
    const deltaText = growth && growth.delta > 0 ? ` (+${growth.delta} vs ${growth.baseRef})` : "";
    return createIssue({
      ruleId: "FILE_SIZE_CEILING",
      severity: "error",
      file: rel,
      line: lines,
      what: `File is ${lines} ${unit} lines${deltaText} (hard ceiling: ${limits.hardLimit})`,
      why: "Oversized files accumulate mixed responsibilities and degrade human and AI comprehension",
      fix: `Extract a cohesive domain or layer boundary out of ${rel} (avoid grab-bag *-helpers splits or stripping comments); if legitimately declarative/cohesive, add a permanent allowlist entry with a reason in standards.json.`,
    });
  }
  if (growth && lines > limits.targetLimit && growth.delta > growth.maxGrowthLines) {
    return createIssue({
      ruleId: "FILE_SIZE_APPEND_GROWTH",
      severity: "error",
      file: rel,
      line: lines,
      what: `File grew by +${growth.delta} ${unit} lines (${growth.baseLines} -> ${lines} vs ${growth.baseRef}) above soft target ${limits.targetLimit} (max append delta: +${growth.maxGrowthLines})`,
      why: "Appending large blocks onto already-large files creates god-modules instead of cohesive boundaries",
      fix: `Extract the new capability into a focused module rather than appending to ${rel} (avoid arbitrary *-helpers splits).`,
    });
  }
  if (lines > limits.targetLimit) {
    return createIssue({
      ruleId: "FILE_SIZE_TARGET",
      severity: "warn",
      file: rel,
      line: lines,
      what: `File is ${lines} ${unit} lines (soft target: <= ${limits.targetLimit}, hard ceiling: ${limits.hardLimit})`,
      why: "Files past the soft target are candidates for cohesive decomposition and enforce an append-growth cap",
      fix: `Consider extracting a cohesive domain or layer boundary from ${rel} before appending new features.`,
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

function parseMaxGrowth(value) {
  if (value === false || value === null) return null;
  return parsePositiveInt(value ?? 100, "maxGrowthLines");
}

function resolveSizeContext(cwd, config, { cliLimits, env }, issues) {
  const countMode = config.countMode ?? "logical";
  if (countMode !== "logical" && countMode !== "raw") {
    throw new Error(`Invalid countMode: "${countMode}" (expected "logical" or "raw").`);
  }
  const limits = {
    targetLimit: parsePositiveInt(config.targetLimit ?? 400, "targetLimit"),
    hardLimit: parsePositiveInt(config.hardLimit ?? 750, "hardLimit"),
  };
  if (limits.targetLimit > limits.hardLimit) {
    throw new Error(
      `Invalid size limits: targetLimit (${limits.targetLimit}) must be <= hardLimit (${limits.hardLimit}).`
    );
  }
  const maxGrowthLines = parseMaxGrowth(config.maxGrowthLines);
  const extensionLimits = cliLimits
    ? new Map()
    : parseExtensionLimits(config.extensionLimits, limits);
  const baseResolution =
    maxGrowthLines !== null || config.baseRef
      ? resolveBaseRef(cwd, { explicitBaseRef: config.baseRef ?? null, env })
      : { ref: null, invalidExplicitRef: null };
  if (baseResolution.invalidExplicitRef) {
    issues.push(
      createIssue({
        ruleId: "FILE_SIZE_BASE_REF_INVALID",
        severity: "error",
        file: "standards.json",
        line: 1,
        what: `Configured baseRef "${baseResolution.invalidExplicitRef}" could not be resolved in git`,
        why: "Append-growth checks require a valid commit or ref to compare against",
        fix: `Fetch "${baseResolution.invalidExplicitRef}" (e.g. git fetch origin) or pass a valid ref via --base / sizes.baseRef.`,
      })
    );
  }
  return {
    limits,
    extensionLimits,
    maxGrowthLines,
    baseRef: baseResolution.ref,
    metricOpts: { countMode, ignoreInlineTests: config.ignoreInlineTests !== false },
    unit: countMode === "logical" ? "logical" : "raw",
  };
}

function reportOrphanAllowlist(allowlist, matchedKeys, issues) {
  for (const key of [...allowlist.keys()].sort()) {
    if (matchedKeys.has(key)) continue;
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
}

export function checkSizes(
  cwd,
  config,
  { now = new Date(), explicitRoots = false, cliLimits = false, env = process.env } = {}
) {
  const issues = [];
  const ctx = resolveSizeContext(cwd, config, { cliLimits, env }, issues);
  const allowlist = parseAllowlistMap(config.allowlist, issues);
  const files = collectCandidateFiles(cwd, config, explicitRoots, issues);
  const matchedAllowlistKeys = new Set();

  for (const { abs, rel } of files) {
    const ext = path.extname(rel).toLowerCase();
    const fileLimits = ctx.extensionLimits.get(ext) ?? ctx.limits;
    const lines = measureFileLines(fs.readFileSync(abs, "utf8"), rel, ctx.metricOpts);
    const allow = allowlist.get(rel);
    if (allow) matchedAllowlistKeys.add(rel);
    const growth =
      !allow && lines > fileLimits.targetLimit
        ? measureGrowth(cwd, ctx.baseRef, rel, lines, ctx.maxGrowthLines, ctx.metricOpts)
        : null;
    const issue = allow
      ? evaluateAllowlistedFile(rel, lines, allow, fileLimits, now, ctx.unit)
      : evaluateStandardFile(rel, lines, fileLimits, growth, ctx.unit);
    if (issue) issues.push(issue);
  }

  reportOrphanAllowlist(allowlist, matchedAllowlistKeys, issues);
  return { name: "sizes", checkedCount: files.length, issues };
}
