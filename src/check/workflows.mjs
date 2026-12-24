import fs from "node:fs";
import path from "node:path";
import { createIssue } from "./format.mjs";
import { toPosix } from "./glob.mjs";

const USES_LINE_REGEX = /^\s*(?:-\s+)?uses:\s*["']?([^\s#"']+)["']?(.*)$/;
const PIN_COMMENT_REGEX = /#\s*v\d+(?:\.\d+)*/;
const SHA_PIN_REGEX = /@[0-9a-f]{40}$/;
const UNSAFE_EXPR_REGEX = /\$\{\{([\s\S]*?)\}\}/g;
const DANGEROUS_CONTEXT_REGEX = /\b(?:github\.event\.|github\.head_ref\b|inputs\.)/;
const WRITE_ALL_PERMISSIONS_REGEX = /^\s*permissions:\s*["']?write-all["']?(?:\s+#.*)?$/i;

function listYamlFiles(absDir, cwd) {
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) return [];
  const results = [];
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const abs = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listYamlFiles(abs, cwd));
    } else if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) {
      results.push({ abs, rel: toPosix(path.relative(cwd, abs)) });
    }
  }
  return results.sort((a, b) => a.rel.localeCompare(b.rel));
}

function checkDuplicateDepBots(cwd, config, issues) {
  if (config.forbidDependabotWithRenovate === false) return 0;
  const dependabotPaths = [".github/dependabot.yml", ".github/dependabot.yaml"];
  const renovatePaths = ["renovate.json", ".github/renovate.json", ".github/renovate.json5"];
  const dependabotFile = dependabotPaths.find((p) => fs.existsSync(path.join(cwd, p)));
  const renovateFile = renovatePaths.find((p) => fs.existsSync(path.join(cwd, p)));

  if (dependabotFile && renovateFile) {
    issues.push(
      createIssue({
        ruleId: "WORKFLOW_DUPLICATE_DEP_BOT",
        severity: "error",
        file: dependabotFile,
        line: 1,
        what: `Both ${dependabotFile} and ${renovateFile} exist in the same repository`,
        why: "Running Dependabot alongside Renovate creates conflicting dependency PRs and duplicate CI churn",
        fix: `Delete ${dependabotFile} and manage dependency updates exclusively via ${renovateFile}.`,
      })
    );
    return 1;
  }
  return 0;
}

function checkUsesLine(rel, lineNum, line, config, issues) {
  if (/^\s*#/.test(line)) return;
  const match = USES_LINE_REGEX.exec(line);
  if (!match) return;

  const ref = match[1];
  const trailing = match[2] ?? "";
  if (ref.startsWith("./")) return;

  const internalPrefixes = config.internalOwnerPrefixes ?? ["padgett-andrew/workflows/"];
  const allowedInternalRef = config.allowedInternalRef ?? "v2";
  if (internalPrefixes.some((p) => ref.startsWith(p))) {
    if (!ref.endsWith(`@${allowedInternalRef}`)) {
      issues.push(
        createIssue({
          ruleId: "WORKFLOW_UNPINNED_ACTION",
          severity: "error",
          file: rel,
          line: lineNum,
          what: `Internal workflow reference "${ref}" does not target @${allowedInternalRef}`,
          why: "Internal control-plane workflows track the floating major tag rather than stale tags or commit SHAs",
          fix: `Update ${rel}:${lineNum} to end with "@${allowedInternalRef}".`,
        })
      );
    }
    return;
  }

  if (!SHA_PIN_REGEX.test(ref)) {
    issues.push(
      createIssue({
        ruleId: "WORKFLOW_UNPINNED_ACTION",
        severity: "error",
        file: rel,
        line: lineNum,
        what: `Third-party action "${ref}" is not pinned to a 40-char commit SHA`,
        why: "Mutable tags on third-party GitHub Actions can be hijacked to execute arbitrary code in CI",
        fix: `Pin ${ref} at ${rel}:${lineNum} to its full 40-char commit SHA with a trailing '# vX.Y.Z' comment.`,
      })
    );
    return;
  }

  if (config.requirePinComment !== false && !PIN_COMMENT_REGEX.test(trailing)) {
    issues.push(
      createIssue({
        ruleId: "WORKFLOW_PIN_COMMENT_MISSING",
        severity: "error",
        file: rel,
        line: lineNum,
        what: `SHA-pinned action "${ref}" is missing a trailing '# vX.Y.Z' version comment`,
        why: "Trailing version comments keep Renovate updates readable and auditable during review",
        fix: `Append '# vX.Y.Z' after the commit SHA at ${rel}:${lineNum}.`,
      })
    );
  }
}

function flagUnsafeExpressions(rel, lineNum, text, issues) {
  UNSAFE_EXPR_REGEX.lastIndex = 0;
  for (const match of text.matchAll(UNSAFE_EXPR_REGEX)) {
    const expr = match[1];
    if (!DANGEROUS_CONTEXT_REGEX.test(expr)) continue;
    issues.push(
      createIssue({
        ruleId: "WORKFLOW_RUN_EXPRESSION_INJECTION",
        severity: "error",
        file: rel,
        line: lineNum,
        what: `Raw expression "\${{ ${expr.trim()} }}" interpolated inside a run: script`,
        why: "Interpolating github.event.*, github.head_ref, or inputs.* directly into shell commands risks script injection",
        fix: `Pass "\${{ ${expr.trim()} }}" through a step env: variable and reference it quoted in ${rel}:${lineNum}.`,
      })
    );
  }
}

function checkRunExpressions(rel, lines, issues) {
  let runBlockIndent = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNum = i + 1;

    if (runBlockIndent !== null) {
      if (!line.trim()) continue;
      const indent = line.match(/^ */)[0].length;
      if (indent > runBlockIndent) {
        flagUnsafeExpressions(rel, lineNum, line, issues);
        continue;
      }
      runBlockIndent = null;
    }

    if (/^\s*#/.test(line)) continue;
    const runMatch = /^(\s*(?:-\s+)?)run:\s*(.*)$/.exec(line);
    if (!runMatch) continue;

    const rest = runMatch[2].trim();
    if (/^[|>][+-]?\d*(?:\s+#.*)?$/.test(rest)) {
      runBlockIndent = runMatch[1].length;
    } else if (rest) {
      flagUnsafeExpressions(rel, lineNum, rest, issues);
    }
  }
}

function sliceJobsSection(lines) {
  const startIdx = lines.findIndex((line) => /^jobs:\s*(?:#.*)?$/.test(line));
  if (startIdx === -1) return [];
  const section = [];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!lines[i].startsWith(" ")) break;
    section.push({ line: lines[i], trimmed, lineNum: i + 1 });
  }
  return section;
}

function recordJobProperty(job, indent, trimmed) {
  job.propIndent ??= indent;
  if (indent !== job.propIndent) return;
  if (/^runs-on:/.test(trimmed)) job.hasRunsOn = true;
  if (/^timeout-minutes:/.test(trimmed)) job.hasTimeout = true;
}

function extractWorkflowJobs(lines) {
  const section = sliceJobsSection(lines);
  if (section.length === 0) return [];
  const jobIndent = section[0].line.match(/^ */)[0].length;
  const jobs = [];
  let current = null;

  for (const { line, trimmed, lineNum } of section) {
    const indent = line.match(/^ */)[0].length;
    if (indent === jobIndent) {
      const jobMatch = /^([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(trimmed);
      current = jobMatch
        ? {
            name: jobMatch[1],
            line: lineNum,
            propIndent: null,
            hasRunsOn: false,
            hasTimeout: false,
          }
        : null;
      if (current) jobs.push(current);
    } else if (current) {
      recordJobProperty(current, indent, trimmed);
    }
  }

  return jobs;
}

function checkJobTimeouts(rel, lines, issues) {
  for (const job of extractWorkflowJobs(lines)) {
    if (job.hasRunsOn && !job.hasTimeout) {
      issues.push(
        createIssue({
          ruleId: "WORKFLOW_MISSING_TIMEOUT",
          severity: "error",
          file: rel,
          line: job.line,
          what: `Job "${job.name}" defines runs-on without timeout-minutes`,
          why: "Jobs without explicit timeout-minutes can hang for up to 6 hours and exhaust CI minutes",
          fix: `Add 'timeout-minutes: 15' (or an appropriate cap) under job "${job.name}" in ${rel}:${job.line}.`,
        })
      );
    }
  }
}

function auditYamlFile(file, isWorkflow, config, issues) {
  const raw = fs.readFileSync(file.abs, "utf8");
  const lines = raw.split(/\r?\n/);

  lines.forEach((line, idx) => {
    checkUsesLine(file.rel, idx + 1, line, config, issues);
    if (!/^\s*#/.test(line) && /^\s*(?:-\s+)?if:.*\bsecrets\./.test(line)) {
      issues.push(
        createIssue({
          ruleId: "WORKFLOW_SECRETS_IN_IF",
          severity: "error",
          file: file.rel,
          line: idx + 1,
          what: "Workflow references secrets.* directly inside an if: expression",
          why: "GitHub Actions rejects or leaks secret presence inside job/step if: conditions",
          fix: `Pass the secret via env: and guard inside the run: shell step at ${file.rel}:${idx + 1}.`,
        })
      );
    }
    if (isWorkflow && !/^\s*#/.test(line) && WRITE_ALL_PERMISSIONS_REGEX.test(line)) {
      issues.push(
        createIssue({
          ruleId: "WORKFLOW_WRITE_ALL_PERMISSIONS",
          severity: "error",
          file: file.rel,
          line: idx + 1,
          what: "Workflow grants overly broad 'permissions: write-all'",
          why: "write-all grants every GITHUB_TOKEN scope instead of least-privilege access",
          fix: `Replace 'permissions: write-all' at ${file.rel}:${idx + 1} with explicit minimal scopes (e.g. 'contents: read').`,
        })
      );
    }
  });

  checkRunExpressions(file.rel, lines, issues);

  if (isWorkflow) {
    if (config.requirePermissions !== false && !/^permissions:/m.test(raw)) {
      issues.push(
        createIssue({
          ruleId: "WORKFLOW_MISSING_PERMISSIONS",
          severity: "error",
          file: file.rel,
          line: 1,
          what: "Workflow does not declare top-level permissions:",
          why: "Explicit top-level permissions enforce least-privilege GITHUB_TOKEN scopes",
          fix: `Add a top-level 'permissions:' block (e.g. 'contents: read') to ${file.rel}.`,
        })
      );
    }
    if (config.requireTimeout !== false) {
      checkJobTimeouts(file.rel, lines, issues);
    }
  }
}

export function checkWorkflows(cwd, config = {}) {
  if (config.enabled === false) {
    return { name: "workflows", checkedCount: 0, issues: [] };
  }

  const workflowsDir = path.join(cwd, config.workflowsDir ?? ".github/workflows");
  const actionsDir = path.join(cwd, config.actionsDir ?? ".github/actions");
  const workflowFiles = listYamlFiles(workflowsDir, cwd);
  const actionFiles = listYamlFiles(actionsDir, cwd);
  const issues = [];

  const depBotChecks = checkDuplicateDepBots(cwd, config, issues);
  for (const file of workflowFiles) {
    auditYamlFile(file, true, config, issues);
  }
  for (const file of actionFiles) {
    auditYamlFile(file, false, config, issues);
  }

  return {
    name: "workflows",
    checkedCount: workflowFiles.length + actionFiles.length + depBotChecks,
    issues,
  };
}
