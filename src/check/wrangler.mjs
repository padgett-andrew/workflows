import fs from "node:fs";
import path from "node:path";
import { createIssue } from "./format.mjs";

export function stripJsoncCommentsPreserveLines(raw) {
  return raw.replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (match) => {
    if (match.startsWith('"')) return match;
    return match.replace(/[^\n]/g, " ");
  });
}

export function stripTomlCommentsPreserveLines(raw) {
  return raw.replace(
    /"""(?:\\.|(?!""")[\s\S])*"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*/g,
    (match) => (match.startsWith("#") ? " ".repeat(match.length) : match)
  );
}

function findLineNumber(lines, regex) {
  for (let i = 0; i < lines.length; i += 1) {
    if (regex.test(lines[i])) return i + 1;
  }
  return 1;
}

function findAllCompatibilityDates(lines, isToml) {
  const dateRegex = isToml
    ? /^\s*compatibility_date\s*=\s*["'](\d{4}-\d{2}-\d{2})["']/
    : /"compatibility_date"\s*:\s*"(\d{4}-\d{2}-\d{2})"/;

  const found = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = dateRegex.exec(lines[i]);
    if (match) found.push({ date: match[1], line: i + 1 });
  }
  return found;
}

function hasTopLevelTomlPreviewUrls(lines) {
  let inSubtable = false;
  for (const line of lines) {
    if (/^\s*\[/.test(line)) {
      inSubtable = true;
      continue;
    }
    if (!inSubtable && /^\s*preview_urls\s*=\s*true\b/.test(line)) {
      return true;
    }
  }
  return false;
}

function stepJsoncChar(ch, state) {
  if (state.inString) {
    if (state.escaped) state.escaped = false;
    else if (ch === "\\") state.escaped = true;
    else if (ch === '"') state.inString = false;
    return;
  }
  if (ch === '"') state.inString = true;
  else if (ch === "{") state.depth += 1;
  else if (ch === "}") state.depth = Math.max(0, state.depth - 1);
}

function scanJsoncLine(line, state) {
  let lineDepth = state.depth;
  for (const ch of line) {
    stepJsoncChar(ch, state);
    if (lineDepth === 0 && state.depth > 0) lineDepth = state.depth;
  }
  return lineDepth;
}

function hasTopLevelJsoncPreviewUrls(stripped) {
  const state = { depth: 0, inString: false, escaped: false };
  for (const line of stripped.split(/\r?\n/)) {
    const lineDepth = scanJsoncLine(line, state);
    if (lineDepth === 1 && /"preview_urls"\s*:\s*true\b/.test(line)) {
      return true;
    }
  }
  return false;
}

export function auditSingleWranglerFile(rel, raw, minDate, requirePreview, issues) {
  const isToml = rel.endsWith(".toml");
  const stripped = isToml
    ? stripTomlCommentsPreserveLines(raw)
    : stripJsoncCommentsPreserveLines(raw);
  const lines = stripped.split(/\r?\n/);
  const dates = findAllCompatibilityDates(lines, isToml);

  if (dates.length === 0) {
    issues.push(
      createIssue({
        ruleId: "HYGIENE_WRANGLER_COMPAT_DATE",
        severity: "error",
        file: rel,
        line: 1,
        what: "Missing compatibility_date in Wrangler configuration",
        why: "Cloudflare Workers require an explicit compatibility_date to pin runtime behavior",
        fix: `Set compatibility_date to >= "${minDate}" in ${rel}.`,
      })
    );
  } else {
    for (const entry of dates) {
      if (entry.date < minDate) {
        issues.push(
          createIssue({
            ruleId: "HYGIENE_WRANGLER_COMPAT_DATE",
            severity: "error",
            file: rel,
            line: entry.line,
            what: `compatibility_date "${entry.date}" is older than floor "${minDate}"`,
            why: "Stale Workers compatibility dates miss security and Web API fixes",
            fix: `Bump compatibility_date in ${rel}:${entry.line} to at least "${minDate}".`,
          })
        );
      }
    }
  }

  if (!requirePreview) return;
  const hasPreview = isToml
    ? hasTopLevelTomlPreviewUrls(lines)
    : hasTopLevelJsoncPreviewUrls(stripped);

  if (!hasPreview) {
    issues.push(
      createIssue({
        ruleId: "HYGIENE_WRANGLER_PREVIEW_URLS",
        severity: "error",
        file: rel,
        line: findLineNumber(lines, /preview_urls/),
        what: "Wrangler config must enable top-level preview_urls: true for PR previews",
        why: "cf-preview.yml uploads preview aliases that fail to route when top-level preview_urls is disabled",
        fix: `Add top-level ${isToml ? "preview_urls = true" : '"preview_urls": true'} to ${rel}.`,
      })
    );
  }
}

export function checkWranglerConfigs(cwd, config, issues, { explicitWranglerFiles = false } = {}) {
  const wranglerFiles = config.wranglerFiles ?? ["wrangler.jsonc", "wrangler.toml"];
  const minDate = config.minCompatibilityDate ?? "2026-01-01";
  const requirePreview = Boolean(config.requirePreviewUrls);
  let checked = 0;

  for (const rel of wranglerFiles) {
    const abs = path.join(cwd, rel);
    if (!fs.existsSync(abs)) {
      if (explicitWranglerFiles) {
        issues.push(
          createIssue({
            ruleId: "HYGIENE_MISSING_FILE",
            severity: "error",
            file: rel,
            line: 1,
            what: `Configured Wrangler file "${rel}" does not exist`,
            why: "A missing explicitly configured Wrangler path silently skips runtime compatibility checks",
            fix: `Create ${rel} or update hygiene.wranglerFiles in standards.json.`,
          })
        );
      }
      continue;
    }
    checked += 1;
    auditSingleWranglerFile(rel, fs.readFileSync(abs, "utf8"), minDate, requirePreview, issues);
  }

  return checked;
}
