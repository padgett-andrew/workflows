import path from "node:path";
import { DEFAULT_CONFIG, loadConfig, mergeConfig } from "./config.mjs";
import { checkDocs } from "./docs.mjs";
import { createIssue, formatGithubAnnotation, formatIssue, summarizeResults } from "./format.mjs";
import { checkHygiene } from "./hygiene.mjs";
import { checkMigrations } from "./migrations.mjs";
import { checkSizes, countLines, parsePositiveInt } from "./sizes.mjs";

const ALL_CHECKS = ["sizes", "hygiene", "docs", "migrations"];

export function runChecks({
  cwd = process.cwd(),
  checks = ALL_CHECKS,
  overrides = {},
  now = new Date(),
} = {}) {
  const absCwd = path.resolve(cwd);
  const { config, error } = loadConfig(absCwd, overrides);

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
          what: `Invalid JSON in standards.json (${error})`,
          why: "padgett-check cannot apply repository-specific budgets when standards.json fails to parse",
          fix: "Fix the JSON syntax error in standards.json and re-run padgett-check.",
        }),
      ],
    };
    return {
      results: [configResult],
      ...summarizeResults([configResult]),
    };
  }

  const requested = checks.length > 0 ? checks : ALL_CHECKS;
  const results = [];

  for (const name of requested) {
    if (name === "sizes") results.push(checkSizes(absCwd, config.sizes, { now }));
    else if (name === "hygiene") results.push(checkHygiene(absCwd, config.hygiene));
    else if (name === "docs") results.push(checkDocs(absCwd, config.docs));
    else if (name === "migrations") results.push(checkMigrations(absCwd, config.migrations));
    else {
      throw new Error(`Unknown check "${name}". Expected one of: ${ALL_CHECKS.join(", ")}`);
    }
  }

  return {
    results,
    ...summarizeResults(results),
  };
}

export {
  ALL_CHECKS,
  checkDocs,
  checkHygiene,
  checkMigrations,
  checkSizes,
  countLines,
  createIssue,
  DEFAULT_CONFIG,
  formatGithubAnnotation,
  formatIssue,
  loadConfig,
  mergeConfig,
  parsePositiveInt,
  summarizeResults,
};
