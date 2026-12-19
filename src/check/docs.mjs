import fs from "node:fs";
import path from "node:path";
import { createIssue } from "./format.mjs";
import { compileGlobs, matchesAnyGlob, toPosix } from "./glob.mjs";

const PLACEHOLDER_CHARS = /[<>*{}$[\]]|\.\.\./;
const SHELL_FENCE_LANGS = new Set(["bash", "sh", "shell", "zsh", "console"]);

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

function loadPackageScripts(cwd, packageDirs = ["."]) {
  const dirs = packageDirs.length > 0 ? packageDirs : ["."];
  let scripts = null;

  for (const dir of dirs) {
    const pkgPath = path.join(cwd, dir === "." ? "package.json" : path.join(dir, "package.json"));
    if (!fs.existsSync(pkgPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (!scripts) scripts = new Set();
      for (const name of Object.keys(parsed.scripts ?? {})) {
        scripts.add(name);
      }
    } catch {
      // Ignore unparseable package.json here; other checks handle syntax errors.
    }
  }

  return scripts;
}

function parseMakefileRuleLine(line, targets) {
  if (/^\s/.test(line) || line.startsWith("#")) return;
  const ruleMatch = /^([A-Za-z0-9_.\s-]+?)\s*:(?!=)/.exec(line);
  if (!ruleMatch || ruleMatch[1].includes("=")) return;
  for (const target of ruleMatch[1].trim().split(/\s+/)) {
    if (target && !target.startsWith(".") && !target.includes("%") && !target.includes("$")) {
      targets.add(target);
    }
  }
}

function collectTargetsFromMakefile(makefilePath, targets, visited) {
  const resolved = path.resolve(makefilePath);
  if (visited.has(resolved) || !fs.existsSync(resolved)) return;
  visited.add(resolved);

  const dir = path.dirname(resolved);
  for (const line of fs.readFileSync(resolved, "utf8").split(/\r?\n/)) {
    const includeMatch = /^-?include\s+(.+)$/.exec(line.trim());
    if (includeMatch) {
      for (const part of includeMatch[1].trim().split(/\s+/)) {
        if (!PLACEHOLDER_CHARS.test(part)) {
          collectTargetsFromMakefile(path.join(dir, part), targets, visited);
        }
      }
      continue;
    }
    parseMakefileRuleLine(line, targets);
  }
}

function loadMakeTargets(cwd) {
  const makefilePath = path.join(cwd, "Makefile");
  if (!fs.existsSync(makefilePath)) return null;
  const targets = new Set();
  collectTargetsFromMakefile(makefilePath, targets, new Set());
  return targets;
}

function normalizeCandidatePath(raw) {
  return raw
    .trim()
    .replace(/^[('"]+|[)'"]+$/g, "")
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

function checkMarkdownLinks(lineWithoutCode, ctx, relDoc, lineNum, issues) {
  const docDir = path.dirname(path.join(ctx.cwd, relDoc));
  for (const match of lineWithoutCode.matchAll(/(?<!!)\[[^\]]*\]\(([^)]+)\)/g)) {
    let rawTarget = match[1].trim();
    if (!rawTarget) continue;
    if (rawTarget.startsWith("<") && rawTarget.includes(">")) {
      rawTarget = rawTarget.slice(1, rawTarget.indexOf(">")).trim();
    } else {
      rawTarget = rawTarget.split(/\s+/)[0];
    }
    if (
      !rawTarget ||
      rawTarget.startsWith("#") ||
      rawTarget.startsWith("?") ||
      rawTarget.startsWith("//") ||
      /^[a-z][a-z0-9+.-]*:/i.test(rawTarget)
    ) {
      continue;
    }

    const cleanTarget = rawTarget.replace(/[#?].*$/, "").replace(/:\d+(?:-\d+)?$/, "");
    if (!cleanTarget || PLACEHOLDER_CHARS.test(cleanTarget)) continue;

    const absTarget = path.resolve(docDir, cleanTarget);
    const relToCwd = toPosix(path.relative(ctx.cwd, absTarget));
    if (matchesAnyGlob(relToCwd, ctx.ignoreGlobs)) continue;
    if (fs.existsSync(absTarget)) continue;

    issues.push(
      createIssue({
        ruleId: "DOCS_BROKEN_PATH",
        severity: "error",
        file: relDoc,
        line: lineNum,
        what: `Document link targets missing path "${cleanTarget}"`,
        why: "Broken relative markdown links in AGENTS.md, ARCHITECTURE.md, or SKILL.md mislead developers and AI agents",
        fix: `Update or remove the link to "${cleanTarget}" at ${relDoc}:${lineNum} (or create the target file).`,
      })
    );
  }
}

function checkSpanCommands(span, ctx, relDoc, lineNum, issues) {
  if (isScopedToSubdir(span)) return;

  if (ctx.npmScripts) {
    for (const match of span.matchAll(/\bnpm\s+run\s+([A-Za-z0-9:._-]+)/g)) {
      const script = match[1].replace(/\.+$/, "");
      if (!script || PLACEHOLDER_CHARS.test(script) || ctx.npmScripts.has(script)) continue;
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
      const target = match[1].replace(/\.+$/, "");
      if (
        !target ||
        target.startsWith("-") ||
        PLACEHOLDER_CHARS.test(target) ||
        ctx.makeTargets.has(target)
      ) {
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

function extractInlineCodeSpans(lineText) {
  const spans = [];
  let stripped = "";
  let i = 0;

  while (i < lineText.length) {
    if (lineText[i] !== "`") {
      stripped += lineText[i];
      i += 1;
      continue;
    }
    let tickCount = 0;
    while (lineText[i + tickCount] === "`") tickCount += 1;
    const delim = "`".repeat(tickCount);
    const closeIdx = lineText.indexOf(delim, i + tickCount);
    if (closeIdx === -1) {
      stripped += lineText.slice(i);
      break;
    }
    const content = lineText.slice(i + tickCount, closeIdx).trim();
    if (content) spans.push(content);
    i = closeIdx + tickCount;
  }

  return { spans, stripped };
}

function processFencedLine(lineText, fence, ctx, relDoc, lineNum, issues) {
  const closeMatch = /^\s*(`{3,}|~{3,})\s*$/.exec(lineText);
  if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.length) {
    return null;
  }
  if (!fence.isShell) return fence;

  const trimmed = lineText.trim().replace(/^\$\s+/, "");
  if (!trimmed || trimmed.startsWith("#")) return fence;
  if (/^cd\s+\S+/.test(trimmed)) {
    fence.scopedSubdir = true;
    return fence;
  }
  if (!fence.scopedSubdir) {
    checkSpanCommands(trimmed, ctx, relDoc, lineNum, issues);
  }
  return fence;
}

function auditDocFile(relDoc, ctx, issues) {
  const lines = fs.readFileSync(path.join(ctx.cwd, relDoc), "utf8").split(/\r?\n/);
  let fence = null;

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i];
    const lineNum = i + 1;

    if (fence) {
      fence = processFencedLine(lineText, fence, ctx, relDoc, lineNum, issues);
      continue;
    }

    const openMatch = /^\s*(`{3,}|~{3,})\s*([^\s`~]*)/.exec(lineText);
    if (openMatch) {
      fence = {
        char: openMatch[1][0],
        length: openMatch[1].length,
        isShell: SHELL_FENCE_LANGS.has(openMatch[2].toLowerCase()),
        scopedSubdir: false,
      };
      continue;
    }

    const { spans, stripped } = extractInlineCodeSpans(lineText);
    for (const span of spans) {
      checkSpanPaths(span, ctx, relDoc, lineNum, issues);
      checkSpanCommands(span, ctx, relDoc, lineNum, issues);
    }
    checkMarkdownLinks(stripped, ctx, relDoc, lineNum, issues);
  }
}

export function checkDocs(cwd, config) {
  const docFiles = discoverDocFiles(cwd, config);
  const ctx = {
    cwd,
    prefixes: config.pathPrefixes ?? [],
    ignoreGlobs: compileGlobs(config.ignorePaths ?? []),
    npmScripts: loadPackageScripts(cwd, config.packageDirs ?? ["."]),
    makeTargets: loadMakeTargets(cwd),
  };
  const issues = [];

  for (const relDoc of docFiles) {
    auditDocFile(relDoc, ctx, issues);
  }

  return { name: "docs", checkedCount: docFiles.length, issues };
}
