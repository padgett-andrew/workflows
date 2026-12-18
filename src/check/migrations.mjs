import fs from "node:fs";
import path from "node:path";
import { createIssue } from "./format.mjs";
import { toPosix } from "./glob.mjs";

const DESTRUCTIVE_PATTERNS = [
  { label: "DROP TABLE", regex: /\bDROP\s+TABLE\b/gi },
  { label: "DROP COLUMN", regex: /\bDROP\s+COLUMN\b/gi },
  { label: "TRUNCATE", regex: /\bTRUNCATE\b(?:\s+TABLE)?/gi },
  { label: "ALTER COLUMN ... TYPE", regex: /\bALTER\s+COLUMN\b[^;]{0,80}\bTYPE\b/gi },
  { label: "RENAME COLUMN", regex: /\bRENAME\s+COLUMN\b/gi },
  { label: "ALTER TABLE ... RENAME TO", regex: /\bALTER\s+TABLE\b[^;]{0,120}\bRENAME\s+TO\b/gi },
];

/**
 * Strips SQL comments while preserving newlines so line offsets remain exact.
 */
function stripSqlCommentsPreserveLines(sql) {
  const withoutBlock = sql.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "));
  return withoutBlock.replace(/--.*$/gm, (match) => " ".repeat(match.length));
}

/**
 * For Goose migrations, blanks out `-- +goose Down` sections while preserving
 * header comments above `-- +goose Up`, `-- +goose Up` SQL, and 1-based line numbers.
 */
function maskGooseDownSections(raw) {
  if (!/^\s*--\s*\+goose\s+(?:Up|Down)\b/im.test(raw)) {
    return raw;
  }

  const lines = raw.split(/\r?\n/);
  let inDown = false;
  return lines
    .map((line) => {
      if (/^\s*--\s*\+goose\s+Up\b/i.test(line)) {
        inDown = false;
        return line;
      }
      if (/^\s*--\s*\+goose\s+Down\b/i.test(line)) {
        inDown = true;
        return "";
      }
      return inDown ? "" : line;
    })
    .join("\n");
}

function lineNumberAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

function parseSafetyAnnotation(raw, allowMarkers) {
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const marker of allowMarkers) {
      const idx = line.indexOf(marker);
      if (idx === -1) continue;
      if (marker.endsWith(":")) {
        const reason = line.slice(idx + marker.length).trim();
        if (reason.length === 0) {
          return { allowed: false, missingReasonLine: i + 1, marker };
        }
        return { allowed: true, missingReasonLine: null, marker };
      }
      return { allowed: true, missingReasonLine: null, marker };
    }
  }
  return { allowed: false, missingReasonLine: null, marker: null };
}

function parseNumericPrefix(fileName) {
  const match = /^(\d+)_/.exec(fileName);
  return match ? Number.parseInt(match[1], 10) : Number.POSITIVE_INFINITY;
}

function collectMigrationDirs(cwd, config) {
  const dirs = [];
  const seen = new Set();
  for (const rel of [...(config.drizzleDirs ?? []), ...(config.gooseDirs ?? [])]) {
    const norm = toPosix(rel).replace(/\/$/, "");
    if (seen.has(norm)) continue;
    const abs = path.join(cwd, norm);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
      seen.add(norm);
      dirs.push({ rel: norm, abs });
    }
  }
  return dirs;
}

function auditMigrationFile(relPath, raw, allowMarkers, issues) {
  const activeSection = maskGooseDownSections(raw);
  const annotation = parseSafetyAnnotation(activeSection, allowMarkers);

  if (annotation.missingReasonLine) {
    issues.push(
      createIssue({
        ruleId: "MIGRATION_MISSING_REASON",
        severity: "error",
        file: relPath,
        line: annotation.missingReasonLine,
        what: `"${annotation.marker}" annotation is missing an explanation`,
        why: "Intentional contract-phase schema drops must document why live code no longer depends on the schema",
        fix: `Add a reason after "${annotation.marker}" at ${relPath}:${annotation.missingReasonLine} (e.g. '-- safe-migration: column unused since v2.1').`,
      })
    );
    return;
  }

  if (annotation.allowed) return;

  const stripped = stripSqlCommentsPreserveLines(activeSection);
  for (const { label, regex } of DESTRUCTIVE_PATTERNS) {
    regex.lastIndex = 0;
    for (const match of stripped.matchAll(regex)) {
      issues.push(
        createIssue({
          ruleId: "MIGRATION_DESTRUCTIVE_SQL",
          severity: "error",
          file: relPath,
          line: lineNumberAt(stripped, match.index ?? 0),
          what: `Destructive SQL (${label}) found in forward migration`,
          why: "Destructive schema changes break zero-downtime deploys and automated rollbacks",
          fix: `Refactor to expand-and-contract, or annotate ${relPath} with '-- safe-migration: <reason>' once live code no longer reads the old schema.`,
        })
      );
    }
  }
}

export function checkMigrations(cwd, config) {
  const dirs = collectMigrationDirs(cwd, config);
  const grandfathered = config.grandfatheredMaxPrefix ?? {};
  const allowMarkers = config.allowMarkers ?? [
    "-- safe-migration:",
    "-- allow-destructive-migration",
  ];
  const issues = [];
  let checkedCount = 0;

  for (const dir of dirs) {
    const maxGrandfathered = Number(grandfathered[dir.rel] ?? -1);
    const sqlFiles = fs
      .readdirSync(dir.abs)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const fileName of sqlFiles) {
      checkedCount += 1;
      if (parseNumericPrefix(fileName) <= maxGrandfathered) continue;
      const raw = fs.readFileSync(path.join(dir.abs, fileName), "utf8");
      auditMigrationFile(`${dir.rel}/${fileName}`, raw, allowMarkers, issues);
    }
  }

  return { name: "migrations", checkedCount, issues };
}
