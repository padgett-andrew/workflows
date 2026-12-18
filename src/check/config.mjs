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
  },
  docs: {
    files: ["AGENTS.md", "ARCHITECTURE.md"],
    skillDirs: [".agents/skills"],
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
};

function mergeSection(defaults, override) {
  if (!override || typeof override !== "object") {
    return structuredClone(defaults);
  }
  const merged = structuredClone(defaults);
  for (const [key, value] of Object.entries(override)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged;
}

export function mergeConfig(userConfig = {}, cliOverrides = {}) {
  const base = {
    sizes: mergeSection(DEFAULT_CONFIG.sizes, userConfig.sizes),
    hygiene: mergeSection(DEFAULT_CONFIG.hygiene, userConfig.hygiene),
    docs: mergeSection(DEFAULT_CONFIG.docs, userConfig.docs),
    migrations: mergeSection(DEFAULT_CONFIG.migrations, userConfig.migrations),
  };

  return {
    sizes: mergeSection(base.sizes, cliOverrides.sizes),
    hygiene: mergeSection(base.hygiene, cliOverrides.hygiene),
    docs: mergeSection(base.docs, cliOverrides.docs),
    migrations: mergeSection(base.migrations, cliOverrides.migrations),
  };
}

export function loadConfig(cwd, cliOverrides = {}) {
  const configPath = path.join(cwd, "standards.json");
  if (!fs.existsSync(configPath)) {
    return { config: mergeConfig({}, cliOverrides), configPath: null, error: null };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return { config: mergeConfig(parsed, cliOverrides), configPath, error: null };
  } catch (err) {
    return {
      config: mergeConfig({}, cliOverrides),
      configPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
