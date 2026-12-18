import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createIssue } from "./format.mjs";
import { compileGlobs, matchesAnyGlob, toPosix } from "./glob.mjs";

const SAFE_ENV_TEMPLATE = /(^|\/)\.(env|dev\.vars)\.(example|template|sample)$/;
const FORBIDDEN_PATTERNS = [
  { label: "env/secrets file", regex: /(^|\/)\.env($|\.)/ },
  { label: "wrangler local secrets file", regex: /(^|\/)\.dev\.vars($|\.)/ },
  { label: "private key or certificate", regex: /\.(pem|key|p12)$/i },
  { label: "local database file", regex: /\.(sqlite|sqlite3|db|db-wal|db-shm)$/i },
  { label: "service account credential", regex: /(^|\/)service-account[^/]*\.json$/i },
];

function listTrackedFiles(cwd) {
  try {
    const output = execFileSync("git", ["ls-files", "-z"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return output.split("\0").filter(Boolean).map(toPosix);
  } catch {
    return null;
  }
}

function checkTrackedForbiddenFiles(cwd, config, issues) {
  const tracked = listTrackedFiles(cwd);
  if (!tracked) return 0;

  const allowGlobs = compileGlobs(config.forbiddenFileAllowlist ?? []);
  for (const rel of tracked) {
    if (SAFE_ENV_TEMPLATE.test(rel)) continue;
    if (matchesAnyGlob(rel, allowGlobs)) continue;

    const match = FORBIDDEN_PATTERNS.find((p) => p.regex.test(rel));
    if (!match) continue;

    issues.push(
      createIssue({
        ruleId: "HYGIENE_FORBIDDEN_FILE",
        severity: "error",
        file: rel,
        line: 1,
        what: `Tracked ${match.label} must not be committed to git`,
        why: "Committing local secrets, keys, or runtime databases leaks credentials into git history",
        fix: `Run 'git rm --cached ${rel}', add it to .gitignore, and rotate any exposed credentials.`,
      })
    );
  }

  return tracked.length;
}

function parseNodeMajor(raw) {
  const match = /^\s*v?(\d+)/.exec(raw);
  return match ? match[1] : null;
}

function checkNodeDockerParity(cwd, config, issues) {
  const nodeFile = config.nodeVersionFile ?? ".node-version";
  const nodeAbs = path.join(cwd, nodeFile);
  if (!fs.existsSync(nodeAbs)) return 0;

  const expectedMajor = parseNodeMajor(fs.readFileSync(nodeAbs, "utf8"));
  if (!expectedMajor) {
    issues.push(
      createIssue({
        ruleId: "HYGIENE_NODE_VERSION_INVALID",
        severity: "error",
        file: nodeFile,
        line: 1,
        what: `Could not parse Node.js major version from ${nodeFile}`,
        why: "CI and Docker parity checks rely on a valid numeric major version in .node-version",
        fix: `Write a single major version (e.g. '24') in ${nodeFile}.`,
      })
    );
    return 1;
  }

  const dockerfiles = config.dockerfiles ?? ["Dockerfile"];
  let checked = 1;

  for (const rel of dockerfiles) {
    const abs = path.join(cwd, rel);
    if (!fs.existsSync(abs)) continue;
    checked += 1;
    const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/);

    lines.forEach((lineText, idx) => {
      const trimmed = lineText.trim();
      if (!/^FROM\s+/i.test(trimmed)) return;
      const nodeMatch =
        /(?:^|\s)(?:(?:docker\.io\/)?library\/)?node:(\d+)(?:[.\-\w:@]*)?(?=\s|$)/i.exec(trimmed);
      if (!nodeMatch) return;
      const dockerMajor = nodeMatch[1];
      if (dockerMajor !== expectedMajor) {
        issues.push(
          createIssue({
            ruleId: "HYGIENE_NODE_DOCKER_MISMATCH",
            severity: "error",
            file: rel,
            line: idx + 1,
            what: `Dockerfile uses node:${dockerMajor} while ${nodeFile} pins Node ${expectedMajor}`,
            why: "Mismatched Node majors between local/CI and Docker cause subtle runtime drift",
            fix: `Update ${rel}:${idx + 1} to use node:${expectedMajor} (or align ${nodeFile}).`,
          })
        );
      }
    });
  }

  return checked;
}

function findLineNumber(lines, regex) {
  for (let i = 0; i < lines.length; i += 1) {
    if (regex.test(lines[i])) return i + 1;
  }
  return 1;
}

function stripJsoncCommentsPreserveLines(raw) {
  return raw.replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (match) => {
    if (match.startsWith('"')) return match;
    return match.replace(/[^\n]/g, " ");
  });
}

function stripTomlCommentsPreserveLines(raw) {
  return raw.replace(/"(?:\\.|[^"\\])*"|'[^'\r\n]*'|#[^\r\n]*/g, (match) => {
    if (match.startsWith('"') || match.startsWith("'")) return match;
    return " ".repeat(match.length);
  });
}

function findCompatibilityDate(lines, isToml) {
  const dateRegex = isToml
    ? /^\s*compatibility_date\s*=\s*["'](\d{4}-\d{2}-\d{2})["']/
    : /"compatibility_date"\s*:\s*"(\d{4}-\d{2}-\d{2})"/;

  for (let i = 0; i < lines.length; i += 1) {
    const match = dateRegex.exec(lines[i]);
    if (match) return { date: match[1], line: i + 1 };
  }
  return null;
}

function auditSingleWranglerFile(rel, raw, minDate, requirePreview, issues) {
  const isToml = rel.endsWith(".toml");
  const stripped = isToml
    ? stripTomlCommentsPreserveLines(raw)
    : stripJsoncCommentsPreserveLines(raw);
  const lines = stripped.split(/\r?\n/);
  const found = findCompatibilityDate(lines, isToml);

  if (!found) {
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
  } else if (found.date < minDate) {
    issues.push(
      createIssue({
        ruleId: "HYGIENE_WRANGLER_COMPAT_DATE",
        severity: "error",
        file: rel,
        line: found.line,
        what: `compatibility_date "${found.date}" is older than floor "${minDate}"`,
        why: "Stale Workers compatibility dates miss security and Web API fixes",
        fix: `Bump compatibility_date in ${rel}:${found.line} to at least "${minDate}".`,
      })
    );
  }

  if (!requirePreview) return;
  const previewRegex = isToml ? /^\s*preview_urls\s*=\s*true\b/ : /"preview_urls"\s*:\s*true\b/;
  if (!lines.some((l) => previewRegex.test(l))) {
    issues.push(
      createIssue({
        ruleId: "HYGIENE_WRANGLER_PREVIEW_URLS",
        severity: "error",
        file: rel,
        line: findLineNumber(lines, /preview_urls/),
        what: "Wrangler config must enable preview_urls: true for PR previews",
        why: "cf-preview.yml uploads preview aliases that fail to route when preview_urls is disabled",
        fix: `Add ${isToml ? "preview_urls = true" : '"preview_urls": true'} to ${rel}.`,
      })
    );
  }
}

function checkWranglerConfigs(cwd, config, issues) {
  const wranglerFiles = config.wranglerFiles ?? ["wrangler.jsonc", "wrangler.toml"];
  const minDate = config.minCompatibilityDate ?? "2026-01-01";
  const requirePreview = Boolean(config.requirePreviewUrls);
  let checked = 0;

  for (const rel of wranglerFiles) {
    const abs = path.join(cwd, rel);
    if (!fs.existsSync(abs)) continue;
    checked += 1;
    auditSingleWranglerFile(rel, fs.readFileSync(abs, "utf8"), minDate, requirePreview, issues);
  }

  return checked;
}

export function checkHygiene(cwd, config) {
  const issues = [];
  const trackedCount = checkTrackedForbiddenFiles(cwd, config, issues);
  const nodeCount = checkNodeDockerParity(cwd, config, issues);
  const wranglerCount = checkWranglerConfigs(cwd, config, issues);

  return {
    name: "hygiene",
    checkedCount: trackedCount + nodeCount + wranglerCount,
    issues,
  };
}
