import { createRequire } from "node:module";
import path from "node:path";

function resolveFromConsumer(specifier, cwd) {
  const anchor = path.resolve(cwd, "package.json");
  try {
    const req = createRequire(anchor);
    const mod = req(specifier);
    return mod?.default ?? mod;
  } catch {
    const fallbackReq = createRequire(import.meta.url);
    const mod = fallbackReq(specifier);
    return mod?.default ?? mod;
  }
}

/**
 * Builds a minimal ESLint 9+ flat config enforcing ONLY SolidJS 2.0 reactivity
 * rules (`eslint-plugin-solid/configs/v2`) with `@typescript-eslint/parser`.
 * All formatting and general JS/TS linting remains owned by Biome.
 */
export function createSolidEslintConfig({
  files = ["src/**/*.{ts,tsx}"],
  ignores = ["dist/**", "node_modules/**", ".wrangler/**", ".astro/**"],
  rules = {},
  solid,
  parser,
  cwd = process.cwd(),
} = {}) {
  const solidConfig = solid ?? resolveFromConsumer("eslint-plugin-solid/configs/v2", cwd);
  const tsParser = parser ?? resolveFromConsumer("@typescript-eslint/parser", cwd);

  return [
    { ignores },
    {
      ...solidConfig,
      files,
      languageOptions: {
        ...solidConfig.languageOptions,
        parser: tsParser,
        parserOptions: {
          ...solidConfig.languageOptions?.parserOptions,
          ecmaFeatures: {
            ...solidConfig.languageOptions?.parserOptions?.ecmaFeatures,
            jsx: true,
          },
        },
      },
      rules: {
        ...solidConfig.rules,
        ...rules,
      },
    },
  ];
}

export default createSolidEslintConfig;
