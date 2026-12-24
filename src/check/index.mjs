import fs from "node:fs";
import path from "node:path";
import {
  checkComposeDr,
  discoverComposeDatabaseServices,
  isPathExcludedByPatterns,
  parseComposeDatabaseServices,
} from "./compose-dr.mjs";
import { DEFAULT_CONFIG, loadConfig, mergeConfig, validateConfig } from "./config.mjs";
import { checkDocs } from "./docs.mjs";
import {
  createIssue,
  DEFAULT_WARNING_COLLAPSE_LIMIT,
  formatGithubAnnotation,
  formatIssue,
  formatIssuesForDisplay,
  summarizeResults,
} from "./format.mjs";
import { checkHygiene } from "./hygiene.mjs";
import { checkMigrations, maskSqlCommentsAndStrings } from "./migrations.mjs";
import { countLogicalLines, measureFileLines, stripRustInlineTests } from "./size-metrics.mjs";
import { checkSizes, countLines, parsePositiveInt } from "./sizes.mjs";
import { checkWorkflows } from "./workflows.mjs";

const ALL_CHECKS = ["sizes", "hygiene", "docs", "migrations", "workflows", "composeDr"];

export function runChecks({
  cwd = process.cwd(),
  checks = ALL_CHECKS,
  overrides = {},
  now = new Date(),
  strict = false,
  env = process.env,
} = {}) {
  const absCwd = path.resolve(cwd);
  if (!fs.existsSync(absCwd) || !fs.statSync(absCwd).isDirectory()) {
    throw new Error(`Working directory does not exist or is not a directory: "${absCwd}"`);
  }

  const { config, error, explicit } = loadConfig(absCwd, overrides);

  if (error) {
    const configResult = {
      name: "config",
      checkedCount: 1,
      issues: [
        createIssue({
          ruleId: "STANDARDS_CONFIG_INVALID",
          severity: "error",
          file: "standards.json",
          line: 1,
          what: `Invalid standards.json (${error})`,
          why: "padgett-check cannot apply repository-specific budgets when standards.json is malformed or has unknown fields",
          fix: "Fix the schema or JSON syntax error in standards.json and re-run padgett-check.",
        }),
      ],
    };
    return {
      results: [configResult],
      ...summarizeResults([configResult], { strict }),
    };
  }

  const requested = checks.length > 0 ? checks : ALL_CHECKS;
  const isSingleComposeDrRun = checks.length > 0 && checks.every((c) => c === "composeDr");
  const results = [];

  for (const name of requested) {
    if (name === "sizes") {
      results.push(
        checkSizes(absCwd, config.sizes, {
          now,
          explicitRoots: explicit.roots,
          cliLimits: explicit.cliLimits,
          env,
        })
      );
    } else if (name === "hygiene") {
      results.push(checkHygiene(absCwd, config.hygiene, { explicit }));
    } else if (name === "docs") {
      results.push(checkDocs(absCwd, config.docs));
    } else if (name === "migrations") {
      results.push(checkMigrations(absCwd, config.migrations));
    } else if (name === "workflows") {
      results.push(checkWorkflows(absCwd, config.workflows));
    } else if (name === "composeDr") {
      results.push(
        checkComposeDr(absCwd, config.composeDr, {
          explicitRun: isSingleComposeDrRun,
          explicitlyDisabled: explicit.composeDrDisabled,
        })
      );
    } else {
      throw new Error(`Unknown check "${name}". Expected one of: ${ALL_CHECKS.join(", ")}`);
    }
  }

  return {
    results,
    ...summarizeResults(results, { strict }),
  };
}

export {
  ALL_CHECKS,
  checkComposeDr,
  checkDocs,
  checkHygiene,
  checkMigrations,
  checkSizes,
  checkWorkflows,
  countLines,
  countLogicalLines,
  createIssue,
  DEFAULT_CONFIG,
  DEFAULT_WARNING_COLLAPSE_LIMIT,
  discoverComposeDatabaseServices,
  formatGithubAnnotation,
  formatIssue,
  formatIssuesForDisplay,
  isPathExcludedByPatterns,
  loadConfig,
  maskSqlCommentsAndStrings,
  measureFileLines,
  mergeConfig,
  parseComposeDatabaseServices,
  parsePositiveInt,
  stripRustInlineTests,
  summarizeResults,
  validateConfig,
};
