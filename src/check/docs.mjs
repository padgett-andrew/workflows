import fs from "node:fs";
import path from "node:path";
import { createIssue } from "./format.mjs";
import { compileGlobs, matchesAnyGlob, toPosix } from "./glob.mjs";

const PLACEHOLDER_CHARS = /[<>*{}$[\]]|\.\.\./;

function discoverDocFiles(cwd, config) {
  const found = new Set();
  for (const rel of config.files ?? ["AGENTS.md", "ARCHITECTURE.md"]) {
    const abs = path.join(cwd, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      found.add(toPosix(rel));
    }
  }

  for (const skillRoot of config.skillDirs ?? [".agents/skills"]) {
    const absRoot = path.join(cwd, skillRoot);
    if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) continue;
    for (const entry of fs.readdirSync(absRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillFile = path.join(absRoot, entry.name, "SKILL.md");
      if (fs.existsSync(skillFile) && fs.statSync(skillFile).isFile()) {
        found.add(toPosix(path.relative(cwd, skillFile)));
      }
    }
  }

  return [...found].sort();
}

function loadPackageScripts(cwd) {
  const pkgPath = path.join(cwd, "package.json");
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return new Set(Object.keys(parsed.scripts ?? {}));
  } catch {
    return null;
  }
}

function loadMakeTargets(cwd) {
  const makefilePath = path.join(cwd, "Makefile");
  if (!fs.existsSync(makefilePath)) return null;
  const targets = new Set();
  for (const line of fs.readFileSync(makefilePath, "utf8").split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_.-]+)\s*:(?!=)/.exec(line);
    if (match && !match[1].startsWith(".")) {
      targets.add(match[1]);
    }
  }
  return targets;
}

function normalizeCandidatePath(raw) {
  return raw
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .replace(/[),.;:]+$/, "")
    .replace(/#.*$/, "")
    .replace(/:\d+(?:-\d+)?$/, "")
    .replace(/^\.\//, "");
}

function extractPathTokens(span, prefixes) {
  const paths = [];
  for (const raw of span.split(/\s+/)) {
    const candidate = normalizeCandidatePath(raw);
    if (!candidate || candidate.includes("://") || candidate.includes("@")) continue;
    if (PLACEHOLDER_CHARS.test(candidate)) continue;
    if (prefixes.some((p) => candidate.startsWith(p))) {
      paths.push(candidate);
    }
  }
  return paths;
}

function isScopedToSubdir(span) {
  return /(?:^|\s)(?:cd\s+\S+|--prefix\b|-w\b|--workspace\b|-C\b)/.test(span);
}

function checkSpanPaths(span, ctx, relDoc, lineNum, issues) {
  for (const candidate of extractPathTokens(span, ctx.prefixes)) {
    if (matchesAnyGlob(candidate, ctx.ignoreGlobs)) continue;
    if (fs.existsSync(path.resolve(ctx.cwd, candidate))) continue;
    issues.push(
      createIssue({
        ruleId: "DOCS_BROKEN_PATH",
        severity: "error",
        file: relDoc,
        line: lineNum,
        what: `Document references missing path "${candidate}"`,
        why: "Stale paths in AGENTS.md, ARCHITECTURE.md, or SKILL.md mislead developers and AI agents",
        fix: `Update or remove "${candidate}" at ${relDoc}:${lineNum} (or create the missing file).`,
      })
    );
  }
}

function checkSpanCommands(span, ctx, relDoc, lineNum, issues) {
  if (isScopedToSubdir(span)) return;

  if (ctx.npmScripts) {
    for (const match of span.matchAll(/\bnpm\s+run\s+([A-Za-z0-9:_-]+)/g)) {
      const script = match[1];
      if (PLACEHOLDER_CHARS.test(script) || ctx.npmScripts.has(script)) continue;
      issues.push(
        createIssue({
          ruleId: "DOCS_UNKNOWN_NPM_SCRIPT",
          severity: "error",
          file: relDoc,
          line: lineNum,
          what: `Document references "npm run ${script}" which is not defined in package.json`,
          why: "Non-existent command references break local and automated verification loops",
          fix: `Add "${script}" to package.json scripts or update ${relDoc}:${lineNum} to an existing script.`,
        })
      );
    }
  }

  if (ctx.makeTargets) {
    for (const match of span.matchAll(/\bmake\s+([A-Za-z0-9_.-]+)/g)) {
      const target = match[1];
      if (target.startsWith("-") || PLACEHOLDER_CHARS.test(target) || ctx.makeTargets.has(target)) {
        continue;
      }
      issues.push(
        createIssue({
          ruleId: "DOCS_UNKNOWN_MAKE_TARGET",
          severity: "error",
          file: relDoc,
          line: lineNum,
          what: `Document references "make ${target}" which is not defined in Makefile`,
          why: "Non-existent Make targets cause failed verification runs",
          fix: `Define target "${target}" in Makefile or update ${relDoc}:${lineNum}.`,
        })
      );
    }
  }
}

function auditDocFile(relDoc, ctx, issues) {
  const lines = fs.readFileSync(path.join(ctx.cwd, relDoc), "utf8").split(/\r?\n/);
  let inFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i];
    if (/^\s*(```|~~~)/.test(lineText)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    for (const match of lineText.matchAll(/`([^`]+)`/g)) {
      const span = match[1].trim();
      if (!span) continue;
      checkSpanPaths(span, ctx, relDoc, i + 1, issues);
      checkSpanCommands(span, ctx, relDoc, i + 1, issues);
    }
  }
}

export function checkDocs(cwd, config) {
  const docFiles = discoverDocFiles(cwd, config);
  const ctx = {
    cwd,
    prefixes: config.pathPrefixes ?? [],
    ignoreGlobs: compileGlobs(config.ignorePaths ?? []),
    npmScripts: loadPackageScripts(cwd),
    makeTargets: loadMakeTargets(cwd),
  };
  const issues = [];

  for (const relDoc of docFiles) {
    auditDocFile(relDoc, ctx, issues);
  }

  return { name: "docs", checkedCount: docFiles.length, issues };
}
