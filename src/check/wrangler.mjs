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

export function stripJsonTrailingCommas(input) {
  return input.replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, (match) =>
    match.startsWith('"') ? match : ""
  );
}

function parseTomlSegments(headerInner) {
  const segments = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|([A-Za-z0-9_-]+)/g;
  for (const m of headerInner.matchAll(re)) {
    segments.push(m[1] ?? m[2] ?? m[3]);
  }
  return segments;
}

function classifyTomlHeader(headerInner, envTarget) {
  const segs = parseTomlSegments(headerInner);
  if (segs.length === 1 && segs[0] === "vars") return "vars";
  if (!envTarget || segs[0] !== "env" || segs[1] !== envTarget) return "other";
  if (segs.length === 2) return "env-root";
  return segs.length === 3 && segs[2] === "vars" ? "vars" : "other";
}

function extractInlineKey(part) {
  const eq = part.indexOf("=");
  if (eq <= 0) return null;
  const key = part
    .slice(0, eq)
    .trim()
    .replace(/^["']|["']$/g, "");
  return key ? key.toUpperCase() : null;
}

function skipTomlQuote(text, index) {
  if (text[index] === '"') return readJsonStringEnd(text, index) + 1;
  const end = text.indexOf("'", index + 1);
  return end === -1 ? text.length : end + 1;
}

function parseInlineTableKeys(inlineBody) {
  const parts = [];
  let depth = 0;
  let tokenStart = 0;
  for (let i = 0; i < inlineBody.length; i += 1) {
    const ch = inlineBody[i];
    if (ch === '"' || ch === "'") {
      i = skipTomlQuote(inlineBody, i) - 1;
    } else if (ch === "{" || ch === "[") {
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "," && depth === 0) {
      parts.push(inlineBody.slice(tokenStart, i));
      tokenStart = i + 1;
    }
  }
  parts.push(inlineBody.slice(tokenStart));
  return parts.map(extractInlineKey).filter(Boolean);
}

function addTomlLineVarKeys(trimmed, section, keys) {
  if (section === "vars") {
    const assign = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*=/.exec(trimmed);
    const key = assign?.[1] ?? assign?.[2] ?? assign?.[3];
    if (key) keys.add(key.toUpperCase());
    return;
  }
  if (section !== "root" && section !== "env-root") return;
  const dotted = /^vars\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*=/.exec(trimmed);
  const dottedKey = dotted?.[1] ?? dotted?.[2] ?? dotted?.[3];
  if (dottedKey) {
    keys.add(dottedKey.toUpperCase());
    return;
  }
  const inline = /^vars\s*=\s*\{([\s\S]*)\}\s*$/.exec(trimmed);
  if (!inline) return;
  for (const k of parseInlineTableKeys(inline[1])) keys.add(k);
}

export function extractTomlVarKeys(raw, wranglerEnv = "") {
  const keys = new Set();
  const masked = stripTomlCommentsPreserveLines(raw).replace(
    /"""(?:\\.|(?!""")[\s\S])*"""|'''[\s\S]*?'''/g,
    (match) => match.replace(/[^\n]/g, " ")
  );
  const envTarget = String(wranglerEnv || "").trim();
  let section = "root";
  for (const line of masked.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("[[")) {
      section = "other";
      continue;
    }
    const header = /^\[(.+)\]$/.exec(trimmed);
    if (header) {
      section = classifyTomlHeader(header[1], envTarget);
      continue;
    }
    addTomlLineVarKeys(trimmed, section, keys);
  }
  return keys;
}

function collectJsonVarKeys(raw, wranglerEnv) {
  const parsed = JSON.parse(stripJsonTrailingCommas(stripJsoncCommentsPreserveLines(raw)));
  const keys = new Set();
  const envVars = wranglerEnv ? parsed?.env?.[wranglerEnv]?.vars : null;
  for (const bag of [parsed?.vars, envVars]) {
    if (!bag || typeof bag !== "object" || Array.isArray(bag)) continue;
    for (const key of Object.keys(bag)) keys.add(key.toUpperCase());
  }
  return keys;
}

export function readWranglerVarKeys({
  cwd = process.cwd(),
  wranglerConfig = "",
  wranglerEnv = "",
  warn = console.warn,
} = {}) {
  const candidates = wranglerConfig
    ? [wranglerConfig]
    : ["wrangler.jsonc", "wrangler.json", "wrangler.toml"];
  const rel = candidates.find((file) => file && fs.existsSync(path.resolve(cwd, file)));
  if (!rel) return new Set();
  const raw = fs.readFileSync(path.resolve(cwd, rel), "utf8");
  if (/\.toml$/i.test(rel)) return extractTomlVarKeys(raw, wranglerEnv);
  if (!/\.jsonc?$/i.test(rel)) return new Set();
  try {
    return collectJsonVarKeys(raw, wranglerEnv);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warn(`::warning::Could not parse Wrangler config "${rel}" for [vars] exclusion: ${msg}`);
    return new Set();
  }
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

function readJsonStringEnd(text, start) {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === '"') return i;
    i += 1;
  }
  return text.length - 1;
}

function hasTopLevelJsoncPreviewUrls(stripped) {
  let depth = 0;
  let i = 0;

  while (i < stripped.length) {
    const ch = stripped[i];
    if (ch === '"') {
      const end = readJsonStringEnd(stripped, i);
      const token = stripped.slice(i + 1, end);
      if (
        depth === 1 &&
        token === "preview_urls" &&
        /^\s*:\s*true\b/.test(stripped.slice(end + 1))
      ) {
        return true;
      }
      i = end + 1;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    i += 1;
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
