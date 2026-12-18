#!/usr/bin/env node
import {
  ALL_CHECKS,
  formatGithubAnnotation,
  formatIssue,
  parsePositiveInt,
  runChecks,
} from "../src/check/index.mjs";

const USAGE = `padgett-check — Zero-dependency repository fitness CLI (@apadgett/standards)

Usage:
  padgett-check [--all] [--sizes] [--hygiene] [--docs] [--migrations] [--cwd <dir>] [--json]

Check flags:
  --all                 Run all four checks (default when no check flag is given)
  --sizes               400-line warn / 500-line ceiling file-size budget check
  --hygiene             Tracked secret files, Node/Docker parity, and Wrangler checks
  --docs                Verify backticked repo paths, npm scripts, and Make targets in docs
  --migrations          Expand-and-contract SQL migration guard (Drizzle + Goose)

Size override flags (optional; override standards.json):
  --roots <csv>             Comma-separated directories to scan
  --extensions <csv>        Comma-separated file extensions
  --exclude-prefixes <csv>  Comma-separated path prefixes to exclude
  --exclude-suffixes <csv>  Comma-separated file suffixes to exclude
  --target-limit <n>        Soft warning line threshold
  --hard-limit <n>          Hard failure line ceiling

General flags:
  --cwd <dir>           Repository root to check (default: current working directory)
  --json                Emit machine-readable JSON output
  -h, --help            Show this help text
`;

function splitCsv(value) {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const CHECK_FLAGS = {
  "--all": ALL_CHECKS,
  "--sizes": ["sizes"],
  "--hygiene": ["hygiene"],
  "--docs": ["docs"],
  "--migrations": ["migrations"],
};

const SIZE_VALUE_FLAGS = {
  "--roots": ["roots", splitCsv],
  "--extensions": ["extensions", splitCsv],
  "--exclude-prefixes": ["excludePrefixes", splitCsv],
  "--exclude-suffixes": ["excludeSuffixes", splitCsv],
  "--target-limit": ["targetLimit", (v) => parsePositiveInt(v, "--target-limit")],
  "--hard-limit": ["hardLimit", (v) => parsePositiveInt(v, "--hard-limit")],
};

function takeFlagValue(argv, index, flag) {
  const val = argv[index + 1];
  if (val === undefined || val.startsWith("--")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

function parseArgs(argv) {
  const checks = [];
  const sizeOverrides = {};
  let cwd = process.cwd();
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--cwd") {
      cwd = takeFlagValue(argv, i, arg);
      i += 1;
    } else if (CHECK_FLAGS[arg]) {
      checks.push(...CHECK_FLAGS[arg]);
    } else if (SIZE_VALUE_FLAGS[arg]) {
      const [key, transform] = SIZE_VALUE_FLAGS[arg];
      sizeOverrides[key] = transform(takeFlagValue(argv, i, arg));
      i += 1;
    } else {
      throw new Error(`Unknown flag "${arg}". Run padgett-check --help for usage.`);
    }
  }

  return {
    help,
    cwd,
    json,
    checks: [...new Set(checks)],
    overrides: Object.keys(sizeOverrides).length > 0 ? { sizes: sizeOverrides } : {},
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  const report = runChecks({
    cwd: opts.cwd,
    checks: opts.checks,
    overrides: opts.overrides,
  });

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.ok ? 0 : 1);
  }

  const isGha = process.env.GITHUB_ACTIONS === "true";
  for (const issue of report.issues) {
    const line = isGha ? formatGithubAnnotation(issue) : formatIssue(issue);
    if (issue.severity === "error") console.error(line);
    else console.warn(line);
  }

  const counts = report.results.map((r) => `${r.name}:${r.checkedCount}`).join(", ");
  if (!report.ok) {
    console.error(
      `padgett-check failed: ${report.errorCount} error(s), ${report.warningCount} warning(s) [${counts}].`
    );
    process.exit(1);
  }

  console.log(`padgett-check passed: 0 errors, ${report.warningCount} warning(s) [${counts}].`);
}

try {
  main();
} catch (err) {
  console.error(`padgett-check error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
