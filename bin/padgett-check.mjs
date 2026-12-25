#!/usr/bin/env node
import {
  ALL_CHECKS,
  formatIssuesForDisplay,
  parsePositiveInt,
  runChecks,
} from "../src/check/index.mjs";

const USAGE = `padgett-check — Zero-dependency repository fitness CLI (@apadgett/standards)

Usage:
  padgett-check [--all] [--sizes] [--hygiene] [--docs] [--migrations] [--workflows] [--compose-dr] [--cwd <dir>] [--strict] [--verbose] [--json]

Check flags:
  --all                 Run all checks (default when no check flag is given; compose-dr is opt-in via standards.json)
  --sizes               Logical-line size & append-growth check (400 warn / 750 ceiling; 600/1000 .rs)
  --hygiene             Tracked secret files, Node/Docker parity, Wrangler, .npmrc, theme-init checks
  --docs                Verify backticked repo paths, relative links, npm scripts, and Make targets
  --migrations          Expand-and-contract SQL migration guard (Drizzle + Goose)
  --workflows           GitHub Actions SHA pinning, permissions, timeouts, injection, and bot checks
  --compose-dr          Docker Compose Postgres/PostGIS/pgvector backup, restore & data-mount exclusion parity

Size override flags (optional; override standards.json; support --flag=value):
  --roots <csv>             Comma-separated directories to scan
  --extensions <csv>        Comma-separated file extensions
  --exclude-prefixes <csv>  Comma-separated path prefixes to exclude
  --exclude-suffixes <csv>  Comma-separated file suffixes to exclude
  --target-limit <n>        Soft warning line threshold
  --hard-limit <n>          Hard failure line ceiling
  --base <ref>              Git base ref for append-growth checks (auto-uses GITHUB_BASE_REF in PR CI)
  --max-growth <n|off>      Max net lines appended to an existing oversized file (default: 100)
  --count-mode <mode>       Line counting mode: "logical" (default) or "raw"

General flags:
  --cwd <dir>           Repository root to check (default: current working directory)
  --strict              Fail with non-zero exit code on warnings as well as errors (prints all warnings)
  --verbose             Print every warning line without collapsing repetitive per-rule warnings
  --json                Emit machine-readable JSON output
  -h, --help            Show this help text
`;

function splitCsv(value, flag, { allowEmpty = false } = {}) {
  const items = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!allowEmpty && items.length === 0) {
    throw new Error(`Empty value for ${flag}`);
  }
  return items;
}

function parseMaxGrowthFlag(value) {
  const norm = value.trim().toLowerCase();
  if (norm === "off" || norm === "false" || norm === "none") return false;
  return parsePositiveInt(value, "--max-growth");
}

function parseCountModeFlag(value) {
  const norm = value.trim().toLowerCase();
  if (norm !== "logical" && norm !== "raw") {
    throw new Error(`Invalid --count-mode: "${value}" (expected "logical" or "raw").`);
  }
  return norm;
}

const CHECK_FLAGS = new Map([
  ["--all", ALL_CHECKS],
  ["--sizes", ["sizes"]],
  ["--hygiene", ["hygiene"]],
  ["--docs", ["docs"]],
  ["--migrations", ["migrations"]],
  ["--workflows", ["workflows"]],
  ["--compose-dr", ["composeDr"]],
]);

const SIZE_VALUE_FLAGS = new Map([
  ["--roots", ["roots", (v) => splitCsv(v, "--roots")]],
  ["--extensions", ["extensions", (v) => splitCsv(v, "--extensions")]],
  ["--exclude-prefixes", ["excludePrefixes", (v) => splitCsv(v, "--exclude-prefixes")]],
  ["--exclude-suffixes", ["excludeSuffixes", (v) => splitCsv(v, "--exclude-suffixes")]],
  ["--target-limit", ["targetLimit", (v) => parsePositiveInt(v, "--target-limit")]],
  ["--hard-limit", ["hardLimit", (v) => parsePositiveInt(v, "--hard-limit")]],
  ["--base", ["baseRef", (v) => v.trim()]],
  ["--max-growth", ["maxGrowthLines", parseMaxGrowthFlag]],
  ["--count-mode", ["countMode", parseCountModeFlag]],
]);

function takeFlagValue(argv, index, flag, inlineValue) {
  if (inlineValue !== undefined) {
    if (inlineValue.length === 0) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { value: inlineValue, consumedNext: false };
  }
  const val = argv[index + 1];
  if (val === undefined || val === "" || val.startsWith("-")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return { value: val, consumedNext: true };
}

function splitArg(arg) {
  if (!arg.startsWith("--")) return { flag: arg, inlineValue: undefined };
  const eqIdx = arg.indexOf("=");
  if (eqIdx === -1) return { flag: arg, inlineValue: undefined };
  return { flag: arg.slice(0, eqIdx), inlineValue: arg.slice(eqIdx + 1) };
}

function assertNoInlineValue(flag, inlineValue) {
  if (inlineValue !== undefined) {
    throw new Error(`Flag ${flag} does not accept a value`);
  }
}

function handleArg(argv, index, state) {
  const rawArg = argv[index];
  const { flag, inlineValue } = splitArg(rawArg);

  if (flag === "-h" || flag === "--help") {
    state.help = true;
    return 0;
  }
  if (flag === "--json" || flag === "--strict" || flag === "--verbose") {
    assertNoInlineValue(flag, inlineValue);
    state[flag.slice(2)] = true;
    return 0;
  }
  if (flag === "--cwd") {
    const taken = takeFlagValue(argv, index, flag, inlineValue);
    state.cwd = taken.value;
    return taken.consumedNext ? 1 : 0;
  }
  if (CHECK_FLAGS.has(flag)) {
    assertNoInlineValue(flag, inlineValue);
    state.checks.push(...CHECK_FLAGS.get(flag));
    return 0;
  }
  if (SIZE_VALUE_FLAGS.has(flag)) {
    const [key, transform] = SIZE_VALUE_FLAGS.get(flag);
    const taken = takeFlagValue(argv, index, flag, inlineValue);
    state.sizeOverrides[key] = transform(taken.value);
    return taken.consumedNext ? 1 : 0;
  }
  throw new Error(`Unknown flag "${rawArg}". Run padgett-check --help for usage.`);
}

function parseArgs(argv) {
  const state = {
    help: false,
    cwd: process.cwd(),
    json: false,
    strict: false,
    verbose: false,
    checks: [],
    sizeOverrides: {},
  };

  for (let i = 0; i < argv.length; i += 1) {
    i += handleArg(argv, i, state);
  }

  return {
    help: state.help,
    cwd: state.cwd,
    json: state.json,
    strict: state.strict,
    verbose: state.verbose,
    checks: [...new Set(state.checks)],
    overrides: Object.keys(state.sizeOverrides).length > 0 ? { sizes: state.sizeOverrides } : {},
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
    strict: opts.strict,
  });

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.ok ? 0 : 1);
  }

  const isGha = process.env.GITHUB_ACTIONS === "true";
  const useColor = !isGha && Boolean(process.stderr.isTTY) && !process.env.NO_COLOR;
  const displayed = formatIssuesForDisplay(report.issues, {
    isGha,
    collapseWarnings: !opts.strict && !opts.verbose,
    useColor,
  });
  for (const line of displayed.errors) console.error(line);
  for (const line of displayed.warnings) console.warn(line);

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
  const message = err instanceof Error ? err.message : String(err);
  if (process.argv.slice(2).includes("--json")) {
    const payload = {
      ok: false,
      errorCount: 1,
      warningCount: 0,
      error: message,
      results: [],
      issues: [],
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    console.error(`padgett-check error: ${message}`);
  }
  process.exit(1);
}
