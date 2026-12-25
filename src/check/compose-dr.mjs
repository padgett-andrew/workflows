import fs from "node:fs";
import path from "node:path";
import {
  discoverComposeDatabaseServices,
  parseComposeDatabaseServices,
  stripInlineComment,
} from "./compose-parse.mjs";
import { createIssue } from "./format.mjs";
import { globToRegExp, toPosix } from "./glob.mjs";

export { discoverComposeDatabaseServices, parseComposeDatabaseServices };

const DEFAULT_IMAGE_PATTERN = "(?:^|/)(?:postgres|postgis|pgvector)(?:[:@]|$)";

function pushError(issues, ruleId, file, line, what, why, fix) {
  issues.push(createIssue({ ruleId, severity: "error", file, line, what, why, fix }));
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasScriptCommandTarget(scriptText, commandName, containerName) {
  const escapedCmd = escapeRegExp(commandName);
  const escapedTarget = escapeRegExp(containerName);
  const fnDefRe = new RegExp(`^\\s*(?:function\\s+)?${escapedCmd}\\s*\\(\\)`);
  const callRe = new RegExp(`(?:^|[;&|]\\s*)${escapedCmd}\\s+`);
  const argRe = new RegExp(`(?:^|\\s)['"]?${escapedTarget}['"]?(?:\\s|$)`);
  return scriptText.split(/\r?\n/).some((rawLine) => {
    const cleaned = stripInlineComment(rawLine).trim();
    return Boolean(
      cleaned && !fnDefRe.test(cleaned) && callRe.test(cleaned) && argRe.test(cleaned)
    );
  });
}

function parseExcludePatterns(excludesText) {
  return excludesText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => Boolean(line && !line.startsWith("#")))
    .map((line) => line.replace(/\/+$/, "") || "/");
}

function collectPathAncestors(normalized) {
  const candidates = [normalized];
  let parent = path.posix.dirname(normalized);
  while (parent && parent !== "/" && parent !== ".") {
    candidates.push(parent);
    const next = path.posix.dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  return candidates;
}

function matchesUnanchored(candidates, regex) {
  return candidates.some((cand) => {
    const parts = cand.replace(/^\/+/, "").split("/");
    return parts.some((_part, idx) => regex.test(parts.slice(idx).join("/")));
  });
}

export function isPathExcludedByPatterns(hostPath, patterns) {
  const candidates = collectPathAncestors(path.posix.normalize(toPosix(hostPath)));
  return patterns.some((pat) => {
    const regex = globToRegExp(pat);
    return pat.startsWith("/")
      ? candidates.some((cand) => regex.test(cand))
      : matchesUnanchored(candidates, regex);
  });
}

function loadOptionalFile(cwd, relPath, ruleId, label, issues) {
  if (!relPath) return null;
  const absPath = path.resolve(cwd, relPath);
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    pushError(
      issues,
      ruleId,
      toPosix(relPath),
      1,
      `Missing ${label} "${relPath}" required for Compose DR verification`,
      "Disaster recovery parity cannot be verified when the configured script or excludes file is absent",
      `Create "${relPath}" or update composeDr configuration in standards.json.`
    );
    return null;
  }
  return fs.readFileSync(absPath, "utf8");
}

function validateServiceCoverage(
  svc,
  { config, backupText, restoreText, excludePatterns },
  issues
) {
  if (
    backupText !== null &&
    !hasScriptCommandTarget(backupText, config.backupCommand, svc.containerName)
  ) {
    pushError(
      issues,
      "COMPOSE_DR_MISSING_BACKUP",
      svc.file,
      svc.line,
      `Database container "${svc.containerName}" (${svc.image}) is missing a "${config.backupCommand}" call in ${config.backupScript}`,
      "Uncovered database containers will not receive logical dumps during scheduled backups",
      `Add a ${config.backupCommand} invocation for "${svc.containerName}" in ${config.backupScript}.`
    );
  }
  if (
    restoreText !== null &&
    !hasScriptCommandTarget(restoreText, config.restoreCommand, svc.containerName)
  ) {
    pushError(
      issues,
      "COMPOSE_DR_MISSING_RESTORE",
      svc.file,
      svc.line,
      `Database container "${svc.containerName}" (${svc.image}) is missing a "${config.restoreCommand}" call in ${config.restoreScript}`,
      "Bare-metal disaster recovery will skip replaying logical dumps for this database",
      `Add a ${config.restoreCommand} invocation for "${svc.containerName}" in ${config.restoreScript}.`
    );
  }
  if (excludePatterns.length === 0) return;
  for (const mount of svc.dataMounts) {
    if (!isPathExcludedByPatterns(mount, excludePatterns)) {
      pushError(
        issues,
        "COMPOSE_DR_UNEXCLUDED_DATA_MOUNT",
        svc.file,
        svc.line,
        `Live database data mount "${mount}" for "${svc.containerName}" is not excluded by ${config.excludesFile}`,
        "File-level snapshot tools copying live database directories risk corrupt state on restore",
        `Add "${mount}" (or a matching parent glob) to ${config.excludesFile}.`
      );
    }
  }
}

export function checkComposeDr(
  cwd,
  config,
  { explicitRun = false, explicitlyDisabled = false } = {}
) {
  if (explicitlyDisabled || !(config.enabled === true || explicitRun)) {
    return { name: "composeDr", checkedCount: 0, issues: [] };
  }

  const issues = [];
  let imageRegex;
  try {
    imageRegex = new RegExp(config.imagePattern || DEFAULT_IMAGE_PATTERN, "i");
  } catch (err) {
    pushError(
      issues,
      "COMPOSE_DR_INVALID_REGEX",
      "standards.json",
      1,
      `Invalid composeDr.imagePattern regex (${err instanceof Error ? err.message : String(err)})`,
      "Compose DR discovery cannot match database images with a malformed regular expression",
      "Fix composeDr.imagePattern in standards.json to a valid regular expression."
    );
    return { name: "composeDr", checkedCount: 0, issues };
  }

  const { composeFilesCount, services } = discoverComposeDatabaseServices(cwd, config, imageRegex);
  if (services.length === 0) return { name: "composeDr", checkedCount: composeFilesCount, issues };

  const backupText = loadOptionalFile(
    cwd,
    config.backupScript,
    "COMPOSE_DR_MISSING_BACKUP_SCRIPT",
    "backup script",
    issues
  );
  const restoreText = loadOptionalFile(
    cwd,
    config.restoreScript,
    "COMPOSE_DR_MISSING_RESTORE_SCRIPT",
    "restore script",
    issues
  );
  const excludesText = loadOptionalFile(
    cwd,
    config.excludesFile,
    "COMPOSE_DR_MISSING_EXCLUDES_FILE",
    "excludes file",
    issues
  );
  const excludePatterns = excludesText !== null ? parseExcludePatterns(excludesText) : [];
  if (
    excludesText !== null &&
    excludePatterns.length === 0 &&
    services.some((s) => s.dataMounts.length > 0)
  ) {
    pushError(
      issues,
      "COMPOSE_DR_EMPTY_EXCLUDES",
      toPosix(config.excludesFile),
      1,
      `Excludes file "${config.excludesFile}" defines zero active exclusion patterns`,
      "Snapshot backups copying live database files risk corrupting restored data before logical dump replay",
      `Add exclusion globs covering live database data directories to ${config.excludesFile}.`
    );
  }

  const ctx = { config, backupText, restoreText, excludePatterns };
  for (const svc of services) validateServiceCoverage(svc, ctx, issues);
  return { name: "composeDr", checkedCount: services.length, issues };
}
