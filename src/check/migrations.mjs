import fs from "node:fs";
import path from "node:path";
import { createIssue } from "./format.mjs";
import { toPosix } from "./glob.mjs";

const GLOBAL_PATTERNS = [
  { label: "DROP TABLE", regex: /\bDROP\s+TABLE\b/gi },
  { label: "DROP COLUMN", regex: /\bDROP\s+COLUMN\b/gi },
  { label: "TRUNCATE", regex: /\bTRUNCATE\b(?:\s+TABLE)?/gi },
  { label: "RENAME COLUMN", regex: /\bRENAME\s+COLUMN\b/gi },
];

const ALTER_TABLE_PATTERNS = [
  {
    label: "DROP COLUMN",
    regex:
      /\bDROP\s+(?:IF\s+EXISTS\s+)?(?!COLUMN\b|CONSTRAINT\b|DEFAULT\b|NOT\s+NULL\b|EXPRESSION\b|IDENTITY\b|TABLE\b|INDEX\b|TRIGGER\b|POLICY\b|RULE\b|VIEW\b|STATISTICS\b)(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)/gi,
  },
  {
    label: "ALTER COLUMN ... TYPE",
    regex:
      /\bALTER\s+(?:COLUMN\s+)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s+(?:SET\s+DATA\s+)?TYPE\b/gi,
  },
  {
    label: "RENAME COLUMN",
    regex: /\bRENAME\s+(?!COLUMN\b|CONSTRAINT\b|TO\b)(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s+TO\b/gi,
  },
  {
    label: "ALTER TABLE ... RENAME TO",
    regex: /\bALTER\s+TABLE\b[\s\S]*?\bRENAME\s+TO\b/gi,
  },
];

function consumeLineComment(sql, start, out) {
  let i = start;
  while (i < sql.length && sql[i] !== "\n") {
    out.push(" ");
    i += 1;
  }
  return i;
}

function consumeBlockComment(sql, start, out) {
  let depth = 1;
  let i = start + 2;
  out.push(" ", " ");
  while (i < sql.length && depth > 0) {
    if (sql[i] === "/" && sql[i + 1] === "*") {
      depth += 1;
      out.push(" ", " ");
      i += 2;
    } else if (sql[i] === "*" && sql[i + 1] === "/") {
      depth -= 1;
      out.push(" ", " ");
      i += 2;
    } else {
      out.push(sql[i] === "\n" ? "\n" : " ");
      i += 1;
    }
  }
  return i;
}

function consumeSingleQuotedString(sql, start, out) {
  const prev = start > 0 ? sql[start - 1] : "";
  const prevPrev = start > 1 ? sql[start - 2] : "";
  const isEscapeStr = (prev === "e" || prev === "E") && !/[A-Za-z0-9_$]/.test(prevPrev);
  let i = start + 1;
  out.push("'");
  while (i < sql.length) {
    const c = sql[i];
    if (isEscapeStr && c === "\\" && i + 1 < sql.length) {
      out.push(" ", sql[i + 1] === "\n" ? "\n" : " ");
      i += 2;
    } else if (c === "'" && sql[i + 1] === "'") {
      out.push(" ", " ");
      i += 2;
    } else if (c === "'") {
      out.push("'");
      return i + 1;
    } else {
      out.push(c === "\n" ? "\n" : " ");
      i += 1;
    }
  }
  return i;
}

function matchDollarQuoteTag(sql, start) {
  if (sql[start] !== "$") return null;
  const prev = start > 0 ? sql[start - 1] : "";
  if (/[A-Za-z0-9_]/.test(prev)) return null;
  const match = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(start));
  return match ? match[0] : null;
}

function consumeDollarQuotedString(sql, start, tag, out) {
  for (let k = 0; k < tag.length; k += 1) out.push(" ");
  let i = start + tag.length;
  while (i < sql.length) {
    if (sql.startsWith(tag, i)) {
      for (let k = 0; k < tag.length; k += 1) out.push(" ");
      return i + tag.length;
    }
    out.push(sql[i] === "\n" ? "\n" : " ");
    i += 1;
  }
  return i;
}

function consumeDoubleQuotedIdentifier(sql, start, out) {
  out.push('"');
  let i = start + 1;
  while (i < sql.length) {
    const c = sql[i];
    if (c === '"' && sql[i + 1] === '"') {
      out.push('"', '"');
      i += 2;
    } else if (c === '"') {
      out.push('"');
      return i + 1;
    } else {
      out.push(c);
      i += 1;
    }
  }
  return i;
}

/**
 * Character-level SQL lexer that masks `--` line comments, nested `/* *\/` block comments,
 * single-quoted string literals (`'...'` and `E'...'`), and PostgreSQL dollar-quoted blocks
 * (`$$...$$`, `$tag$...$tag$`) while preserving double-quoted identifiers and exact `\n` offsets.
 */
export function maskSqlCommentsAndStrings(sql) {
  const out = [];
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      i = consumeLineComment(sql, i, out);
    } else if (ch === "/" && next === "*") {
      i = consumeBlockComment(sql, i, out);
    } else if (ch === "'") {
      i = consumeSingleQuotedString(sql, i, out);
    } else if (ch === '"') {
      i = consumeDoubleQuotedIdentifier(sql, i, out);
    } else {
      const dollarTag = ch === "$" ? matchDollarQuoteTag(sql, i) : null;
      if (dollarTag) {
        i = consumeDollarQuotedString(sql, i, dollarTag, out);
      } else {
        out.push(ch);
        i += 1;
      }
    }
  }

  return out.join("");
}

function splitStatements(maskedSql) {
  const statements = [];
  let start = 0;
  for (let i = 0; i < maskedSql.length; i += 1) {
    if (maskedSql[i] === ";") {
      statements.push({ text: maskedSql.slice(start, i), offset: start });
      start = i + 1;
    }
  }
  if (start < maskedSql.length) {
    statements.push({ text: maskedSql.slice(start), offset: start });
  }
  return statements;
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

function parseNumericPrefix(relInsideDir) {
  const firstSegment = toPosix(relInsideDir).split("/")[0] ?? "";
  const match = /^(\d+)[_-]/.exec(firstSegment);
  return match ? Number.parseInt(match[1], 10) : Number.POSITIVE_INFINITY;
}

function normalizeDirKey(dir) {
  return toPosix(dir).replace(/^\.\//, "").replace(/\/+$/, "");
}

function collectMigrationDirs(cwd, config) {
  const dirs = [];
  const seen = new Set();
  for (const rel of [...(config.drizzleDirs ?? []), ...(config.gooseDirs ?? [])]) {
    const norm = normalizeDirKey(rel);
    if (!norm || seen.has(norm)) continue;
    const abs = path.join(cwd, norm);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
      seen.add(norm);
      dirs.push({ rel: norm, abs });
    }
  }
  return dirs;
}

function collectSqlFiles(absDir, relBase = "") {
  const found = [];
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "meta") continue;
    const abs = path.join(absDir, entry.name);
    const relInside = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      found.push(...collectSqlFiles(abs, relInside));
    } else if (entry.isFile() && entry.name.endsWith(".sql")) {
      found.push({ abs, relInside });
    }
  }
  return found.sort((a, b) => a.relInside.localeCompare(b.relInside));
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

  const masked = maskSqlCommentsAndStrings(activeSection);
  const fileIssues = [];

  for (const stmt of splitStatements(masked)) {
    if (!stmt.text.trim()) continue;
    const isAlterTable = /\bALTER\s+TABLE\b/i.test(stmt.text);
    const patterns = isAlterTable ? [...GLOBAL_PATTERNS, ...ALTER_TABLE_PATTERNS] : GLOBAL_PATTERNS;

    for (const { label, regex } of patterns) {
      regex.lastIndex = 0;
      for (const match of stmt.text.matchAll(regex)) {
        const absOffset = stmt.offset + (match.index ?? 0);
        fileIssues.push(
          createIssue({
            ruleId: "MIGRATION_DESTRUCTIVE_SQL",
            severity: "error",
            file: relPath,
            line: lineNumberAt(masked, absOffset),
            what: `Destructive SQL (${label}) found in forward migration`,
            why: "Destructive schema changes break zero-downtime deploys and automated rollbacks",
            fix: `Refactor to expand-and-contract, or annotate ${relPath} with '-- safe-migration: <reason>' once live code no longer reads the old schema.`,
          })
        );
      }
    }
  }

  fileIssues.sort((a, b) => a.line - b.line || a.what.localeCompare(b.what));
  issues.push(...fileIssues);
}

export function checkMigrations(cwd, config) {
  const dirs = collectMigrationDirs(cwd, config);
  const grandfathered = new Map();
  for (const [k, v] of Object.entries(config.grandfatheredMaxPrefix ?? {})) {
    grandfathered.set(normalizeDirKey(k), Number(v));
  }
  const allowMarkers = config.allowMarkers ?? [
    "-- safe-migration:",
    "-- allow-destructive-migration",
  ];
  const issues = [];
  let checkedCount = 0;

  for (const dir of dirs) {
    const maxGrandfathered = grandfathered.get(dir.rel) ?? -1;
    for (const { abs, relInside } of collectSqlFiles(dir.abs)) {
      checkedCount += 1;
      if (parseNumericPrefix(relInside) <= maxGrandfathered) continue;
      const raw = fs.readFileSync(abs, "utf8");
      auditMigrationFile(`${dir.rel}/${relInside}`, raw, allowMarkers, issues);
    }
  }

  return { name: "migrations", checkedCount, issues };
}
