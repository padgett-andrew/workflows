import fs from "node:fs";
import path from "node:path";

export function toPosix(filePath) {
  return filePath.split(path.sep).join("/");
}

/**
 * Converts a POSIX glob (`**`, `*`, `?`) into a RegExp without external deps.
 */
export function globToRegExp(pattern) {
  const normalized = toPosix(pattern).replace(/^\.\//, "");
  let regex = "^";
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
        } else {
          regex += ".*";
          i += 2;
        }
      } else {
        regex += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regex += "[^/]";
      i += 1;
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      regex += `\\${ch}`;
      i += 1;
    } else {
      regex += ch;
      i += 1;
    }
  }

  regex += "$";
  return new RegExp(regex);
}

export function compileGlobs(patterns = []) {
  return patterns.filter(Boolean).map((p) => globToRegExp(p));
}

export function matchesAnyGlob(relPath, compiledGlobs) {
  const posix = toPosix(relPath).replace(/^\.\//, "");
  return compiledGlobs.some((re) => re.test(posix));
}

const DEFAULT_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".wrangler",
  ".astro",
  "vendor",
  "__pycache__",
  ".venv",
]);

export function walkDir(absDir, cwd, results = [], skipDirs = DEFAULT_SKIP_DIRS) {
  if (!fs.existsSync(absDir)) return results;
  const stat = fs.statSync(absDir);
  if (stat.isFile()) {
    results.push({ abs: absDir, rel: toPosix(path.relative(cwd, absDir)) });
    return results;
  }
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const abs = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      if (!skipDirs.has(entry.name)) {
        walkDir(abs, cwd, results, skipDirs);
      }
      continue;
    }
    if (entry.isFile()) {
      results.push({ abs, rel: toPosix(path.relative(cwd, abs)) });
    }
  }
  return results;
}
