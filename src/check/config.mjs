import fs from "node:fs";
import path from "node:path";

export const DEFAULT_CONFIG = {
  sizes: {
    roots: ["src", "scripts"],
    extensions: [".ts", ".tsx", ".js", ".mjs", ".cjs", ".astro", ".css", ".go", ".py"],
    targetLimit: 400,
    hardLimit: 500,
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.git/**",
      "**/.wrangler/**",
      "**/.astro/**",
      "**/vendor/**",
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
};

const SECTION_SCHEMAS = {
  sizes: {
    roots: "string[]",
    extensions: "string[]",
    targetLimit: "posInt",
    hardLimit: "posInt",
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
};

const TOP_LEVEL_KEYS = new Set([...Object.keys(SECTION_SCHEMAS), "$schema"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isValidIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map((n) => Number.parseInt(n, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const ALLOWED_ALLOWLIST_KEYS = new Set(["maxLines", "expires", "reason"]);

function validateAllowlistEntry(file, entry, errors) {
  if (typeof entry === "number") {
    if (!Number.isInteger(entry) || entry <= 0) {
      errors.push(`sizes.allowlist["${file}"] must be a positive integer`);
    }
    return;
  }
  if (!isPlainObject(entry)) {
    errors.push(`sizes.allowlist["${file}"] must be a positive integer or object`);
    return;
  }
  for (const k of Object.keys(entry)) {
    if (!ALLOWED_ALLOWLIST_KEYS.has(k)) {
      errors.push(`Unknown key sizes.allowlist["${file}"].${k}`);
    }
  }
  if (!Number.isInteger(entry.maxLines) || entry.maxLines <= 0) {
    errors.push(`sizes.allowlist["${file}"].maxLines must be a positive integer`);
  }
  if (entry.expires !== undefined && !isValidIsoDate(entry.expires)) {
    errors.push(`sizes.allowlist["${file}"].expires must be a valid YYYY-MM-DD date`);
  }
  if (entry.reason !== undefined && typeof entry.reason !== "string") {
    errors.push(`sizes.allowlist["${file}"].reason must be a string`);
  }
}

function validateAllowlist(obj, errors) {
  if (!isPlainObject(obj)) {
    errors.push("sizes.allowlist must be a JSON object mapping paths to limits");
    return;
  }
  for (const [file, entry] of Object.entries(obj)) {
    validateAllowlistEntry(file, entry, errors);
  }
}

function validateThemeInitSync(value, errors) {
  if (value === null || value === false || typeof value === "string") return;
  if (!isPlainObject(value)) {
    errors.push("hygiene.themeInitSync must be null, false, a file path string, or an object");
    return;
  }
  for (const k of Object.keys(value)) {
    if (k !== "target" && k !== "source") {
      errors.push(`Unknown key hygiene.themeInitSync.${k}`);
    }
  }
  if (typeof value.target !== "string" || value.target.trim().length === 0) {
    errors.push("hygiene.themeInitSync.target must be a non-empty string");
  }
  if (value.source !== undefined && (typeof value.source !== "string" || !value.source.trim())) {
    errors.push("hygiene.themeInitSync.source must be a non-empty string");
  }
}

function validateNonNegIntMap(label, value, errors) {
  if (!isPlainObject(value)) {
    errors.push(`${label} must be an object mapping directories to non-negative integers`);
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    if (!Number.isInteger(v) || v < 0) {
      errors.push(`${label}["${k}"] must be a non-negative integer`);
    }
  }
}

const FIELD_VALIDATORS = {
  "string[]": (label, value, errors) => {
    if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
      errors.push(`${label} must be an array of strings`);
    }
  },
  posInt: (label, value, errors) => {
    if (!Number.isInteger(value) || value <= 0) errors.push(`${label} must be a positive integer`);
  },
  boolean: (label, value, errors) => {
    if (typeof value !== "boolean") errors.push(`${label} must be a boolean`);
  },
  string: (label, value, errors) => {
    if (typeof value !== "string") errors.push(`${label} must be a string`);
  },
  isoDate: (label, value, errors) => {
    if (!isValidIsoDate(value)) errors.push(`${label} must be a valid YYYY-MM-DD date`);
  },
  allowlist: (_label, value, errors) => validateAllowlist(value, errors),
  nonNegIntMap: (label, value, errors) => validateNonNegIntMap(label, value, errors),
  themeInitSync: (_label, value, errors) => validateThemeInitSync(value, errors),
};

function validateField(section, key, value, kind, errors) {
  FIELD_VALIDATORS[kind]?.(`${section}.${key}`, value, errors);
}

export function validateConfig(parsed) {
  if (!isPlainObject(parsed)) {
    return ["Root value in standards.json must be a JSON object"];
  }
  const errors = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      errors.push(`Unknown top-level key "${key}" (allowed: ${[...TOP_LEVEL_KEYS].join(", ")})`);
      continue;
    }
    if (key === "$schema") {
      if (typeof value !== "string") errors.push("$schema must be a string");
      continue;
    }
    if (!isPlainObject(value)) {
      errors.push(`Section "${key}" must be a JSON object`);
      continue;
    }
    const schema = SECTION_SCHEMAS[key];
    for (const [field, fieldVal] of Object.entries(value)) {
      if (!Object.hasOwn(schema, field)) {
        errors.push(`Unknown key "${key}.${field}" (allowed: ${Object.keys(schema).join(", ")})`);
        continue;
      }
      validateField(key, field, fieldVal, schema[field], errors);
    }
  }
  return errors;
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

export function mergeConfig(userConfig = {}, cliOverrides = {}) {
  const safeUser = isPlainObject(userConfig) ? userConfig : {};
  const safeCli = isPlainObject(cliOverrides) ? cliOverrides : {};

  const sections = ["sizes", "hygiene", "docs", "migrations", "workflows"];
  const merged = {};
  for (const section of sections) {
    const withUser = mergeSection(DEFAULT_CONFIG[section], safeUser[section]);
    merged[section] = mergeSection(withUser, safeCli[section]);
  }

  if (Array.isArray(merged.sizes.extraExclude) && merged.sizes.extraExclude.length > 0) {
    merged.sizes.exclude = [...new Set([...merged.sizes.exclude, ...merged.sizes.extraExclude])];
  }

  return merged;
}

export function loadConfig(cwd, cliOverrides = {}) {
  const configPath = path.join(cwd, "standards.json");
  const cliExplicit = {
    roots: Boolean(cliOverrides?.sizes?.roots),
    dockerfiles: false,
    wranglerFiles: false,
    nodeVersionFile: false,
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
        dockerfiles: Object.hasOwn(parsed.hygiene ?? {}, "dockerfiles"),
        wranglerFiles: Object.hasOwn(parsed.hygiene ?? {}, "wranglerFiles"),
        nodeVersionFile: Object.hasOwn(parsed.hygiene ?? {}, "nodeVersionFile"),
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
