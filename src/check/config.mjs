import fs from "node:fs";
import path from "node:path";
import { isPlainObject, isValidIsoDate, validateConfigAgainstSchema } from "./config-validate.mjs";

export { isValidIsoDate };

export const DEFAULT_CONFIG = {
  sizes: {
    roots: ["src", "scripts"],
    extensions: [".ts", ".tsx", ".js", ".mjs", ".cjs", ".astro", ".css", ".go", ".py", ".rs"],
    countMode: "logical",
    ignoreInlineTests: true,
    targetLimit: 400,
    hardLimit: 750,
    extensionLimits: {
      ".rs": { targetLimit: 600, hardLimit: 1000 },
    },
    maxGrowthLines: 100,
    baseRef: null,
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.git/**",
      "**/.wrangler/**",
      "**/.astro/**",
      "**/vendor/**",
      "**/target/**",
      "**/__pycache__/**",
      "**/.venv/**",
    ],
    extraExclude: [],
    excludePrefixes: [],
    excludeSuffixes: [],
    allowlist: {},
  },
  hygiene: {
    nodeVersionFile: ".node-version",
    dockerfiles: ["Dockerfile"],
    wranglerFiles: ["wrangler.jsonc", "wrangler.toml"],
    minCompatibilityDate: "2026-01-01",
    requirePreviewUrls: false,
    forbiddenFileAllowlist: [],
    packageDirs: ["."],
    requireNpmrcAllowGit: true,
    themeInitSync: null,
  },
  docs: {
    files: ["AGENTS.md", "ARCHITECTURE.md"],
    skillDirs: [".agents/skills"],
    packageDirs: ["."],
    pathPrefixes: [
      "src/",
      "scripts/",
      "docs/",
      "tests/",
      "configs/",
      "bin/",
      "backend/",
      "frontend/",
      ".github/",
      "templates/",
    ],
    ignorePaths: [],
  },
  migrations: {
    drizzleDirs: ["drizzle"],
    gooseDirs: ["backend/migrations", "backend/internal/db/migrations", "migrations"],
    grandfatheredMaxPrefix: {},
    allowMarkers: ["-- safe-migration:", "-- allow-destructive-migration"],
  },
  workflows: {
    enabled: true,
    workflowsDir: ".github/workflows",
    actionsDir: ".github/actions",
    internalOwnerPrefixes: ["padgett-andrew/workflows/"],
    allowedInternalRef: "v2",
    requirePinComment: true,
    requirePermissions: true,
    requireTimeout: true,
    forbidDependabotWithRenovate: true,
  },
  composeDr: {
    enabled: false,
    composeGlobs: [
      "stacks/*/compose.yaml",
      "stacks/*/compose.yml",
      "stacks/*/docker-compose.yaml",
      "stacks/*/docker-compose.yml",
    ],
    backupScript: "scripts/backup.sh",
    backupCommand: "dump_postgres",
    restoreScript: "scripts/restore.sh",
    restoreCommand: "restore_postgres",
    excludesFile: "scripts/restic-excludes.txt",
    hostRoot: "/opt/stacks",
    dataTargets: ["/var/lib/postgresql"],
    imagePattern: "(?:^|/)(?:postgres|postgis|pgvector)(?:[:@]|$)",
    ignoreContainers: [],
  },
};

const SECTION_SCHEMAS = {
  sizes: {
    roots: "string[]",
    extensions: "string[]",
    countMode: "countMode",
    ignoreInlineTests: "boolean",
    targetLimit: "posInt",
    hardLimit: "posInt",
    extensionLimits: "extensionLimits",
    maxGrowthLines: "nullablePosInt",
    baseRef: "nullableString",
    exclude: "string[]",
    extraExclude: "string[]",
    excludePrefixes: "string[]",
    excludeSuffixes: "string[]",
    allowlist: "allowlist",
  },
  hygiene: {
    nodeVersionFile: "string",
    dockerfiles: "string[]",
    wranglerFiles: "string[]",
    minCompatibilityDate: "isoDate",
    requirePreviewUrls: "boolean",
    forbiddenFileAllowlist: "string[]",
    packageDirs: "string[]",
    requireNpmrcAllowGit: "boolean",
    themeInitSync: "themeInitSync",
  },
  docs: {
    files: "string[]",
    skillDirs: "string[]",
    packageDirs: "string[]",
    pathPrefixes: "string[]",
    ignorePaths: "string[]",
  },
  migrations: {
    drizzleDirs: "string[]",
    gooseDirs: "string[]",
    grandfatheredMaxPrefix: "nonNegIntMap",
    allowMarkers: "string[]",
  },
  workflows: {
    enabled: "boolean",
    workflowsDir: "string",
    actionsDir: "string",
    internalOwnerPrefixes: "string[]",
    allowedInternalRef: "string",
    requirePinComment: "boolean",
    requirePermissions: "boolean",
    requireTimeout: "boolean",
    forbidDependabotWithRenovate: "boolean",
  },
  composeDr: {
    enabled: "boolean",
    composeGlobs: "string[]",
    backupScript: "nullableString",
    backupCommand: "string",
    restoreScript: "nullableString",
    restoreCommand: "string",
    excludesFile: "nullableString",
    hostRoot: "string",
    dataTargets: "string[]",
    imagePattern: "string",
    ignoreContainers: "string[]",
  },
};

export function validateConfig(parsed) {
  return validateConfigAgainstSchema(parsed, SECTION_SCHEMAS);
}

function mergeSection(defaults, override) {
  if (!isPlainObject(override)) {
    return structuredClone(defaults);
  }
  const merged = structuredClone(defaults);
  for (const [key, value] of Object.entries(override)) {
    if (value !== undefined) {
      merged[key] = structuredClone(value);
    }
  }
  return merged;
}

function mergeExtensionLimits(baseMap, overrideMap) {
  const merged = structuredClone(baseMap ?? {});
  if (!isPlainObject(overrideMap)) return merged;
  for (const [rawExt, entry] of Object.entries(overrideMap)) {
    const ext = rawExt.startsWith(".") ? rawExt.toLowerCase() : `.${rawExt.toLowerCase()}`;
    if (entry === null) {
      delete merged[ext];
    } else if (isPlainObject(entry)) {
      merged[ext] = structuredClone(entry);
    }
  }
  return merged;
}

export function mergeConfig(userConfig = {}, cliOverrides = {}) {
  const safeUser = isPlainObject(userConfig) ? userConfig : {};
  const safeCli = isPlainObject(cliOverrides) ? cliOverrides : {};

  const sections = ["sizes", "hygiene", "docs", "migrations", "workflows", "composeDr"];
  const merged = {};
  for (const section of sections) {
    const withUser = mergeSection(DEFAULT_CONFIG[section], safeUser[section]);
    merged[section] = mergeSection(withUser, safeCli[section]);
  }

  // Opt-in ergonomics: declaring a `composeDr` block enables it unless `enabled: false` is explicit
  if (
    isPlainObject(safeUser.composeDr) &&
    !Object.hasOwn(safeUser.composeDr, "enabled") &&
    !Object.hasOwn(safeCli.composeDr ?? {}, "enabled")
  ) {
    merged.composeDr.enabled = true;
  }

  merged.sizes.extensionLimits = mergeExtensionLimits(
    mergeExtensionLimits(DEFAULT_CONFIG.sizes.extensionLimits, safeUser.sizes?.extensionLimits),
    safeCli.sizes?.extensionLimits
  );

  if (Array.isArray(merged.sizes.extraExclude) && merged.sizes.extraExclude.length > 0) {
    merged.sizes.exclude = [...new Set([...merged.sizes.exclude, ...merged.sizes.extraExclude])];
  }

  return merged;
}

export function loadConfig(cwd, cliOverrides = {}) {
  const configPath = path.join(cwd, "standards.json");
  const cliSizes = isPlainObject(cliOverrides?.sizes) ? cliOverrides.sizes : {};
  const cliExplicit = {
    roots: Boolean(cliSizes.roots),
    cliLimits: cliSizes.targetLimit !== undefined || cliSizes.hardLimit !== undefined,
    baseRef: typeof cliSizes.baseRef === "string" && cliSizes.baseRef.trim().length > 0,
    dockerfiles: false,
    wranglerFiles: false,
    nodeVersionFile: false,
    composeDr: false,
    composeDrDisabled: false,
  };

  if (!fs.existsSync(configPath)) {
    return {
      config: mergeConfig({}, cliOverrides),
      configPath: null,
      error: null,
      explicit: cliExplicit,
    };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const validationErrors = validateConfig(parsed);
    if (validationErrors.length > 0) {
      return {
        config: mergeConfig({}, cliOverrides),
        configPath,
        error: validationErrors.join("; "),
        explicit: cliExplicit,
      };
    }
    return {
      config: mergeConfig(parsed, cliOverrides),
      configPath,
      error: null,
      explicit: {
        roots: cliExplicit.roots || Object.hasOwn(parsed.sizes ?? {}, "roots"),
        cliLimits: cliExplicit.cliLimits,
        baseRef: cliExplicit.baseRef || Boolean(parsed.sizes?.baseRef),
        dockerfiles: Object.hasOwn(parsed.hygiene ?? {}, "dockerfiles"),
        wranglerFiles: Object.hasOwn(parsed.hygiene ?? {}, "wranglerFiles"),
        nodeVersionFile: Object.hasOwn(parsed.hygiene ?? {}, "nodeVersionFile"),
        composeDr: Object.hasOwn(parsed, "composeDr"),
        composeDrDisabled: parsed.composeDr?.enabled === false,
      },
    };
  } catch (err) {
    return {
      config: mergeConfig({}, cliOverrides),
      configPath,
      error: err instanceof Error ? err.message : String(err),
      explicit: cliExplicit,
    };
  }
}
