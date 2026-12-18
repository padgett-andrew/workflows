import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createSolidEslintConfig } from "../configs/eslint-solid.config.mjs";
import {
  extractTag,
  extractWorkflowRefs,
  formatAuditMarkdown,
  resolveNodeVersionPaths,
} from "../scripts/portfolio-audit.mjs";

const require = createRequire(import.meta.url);
const { createDepcruiseConfig } = require("../configs/depcruise.base.cjs");

const REPO_ROOT = path.resolve(".");

describe("shared config presets & package manifest", () => {
  it("parses all JSON presets cleanly", () => {
    const jsonFiles = [
      "package.json",
      "biome-manifest.json",
      "renovate.json",
      "standards.json",
      "configs/biome.base.json",
      "configs/biome-worker.json",
      "configs/tsconfig.base.json",
      "configs/tsconfig.solid.json",
      "configs/tsconfig.astro.json",
      "configs/renovate.json",
      "configs/portfolio.json",
    ];
    for (const rel of jsonFiles) {
      const parsed = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"));
      assert.equal(typeof parsed, "object", `${rel} must be a JSON object`);
    }
  });

  it("declares valid Node ESM exports and Biome 2.6 manifest without mixed export keys", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    assert.equal(pkg.name, "@apadgett/standards");
    assert.equal(pkg.version, "2.0.0");
    assert.equal(pkg.type, "module");
    assert.equal(pkg.private, false);

    const exportKeys = Object.keys(pkg.exports);
    assert.ok(
      exportKeys.every((k) => k.startsWith(".")),
      "All top-level exports keys must start with '.' for Node ESM compatibility"
    );
    assert.equal(pkg.exports["."].biome, "./biome-manifest.json");
    assert.equal(pkg.exports["./biome"], "./configs/biome.base.json");
    assert.equal(pkg.exports["./biome-worker"], "./configs/biome-worker.json");

    for (const [subpath, target] of Object.entries(pkg.exports)) {
      const targets = typeof target === "string" ? [target] : Object.values(target);
      for (const fileTarget of targets) {
        assert.ok(
          fs.existsSync(path.join(REPO_ROOT, fileTarget)),
          `Export ${subpath} -> ${fileTarget} must exist`
        );
      }
    }

    const manifest = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "biome-manifest.json"), "utf8")
    );
    assert.equal(manifest.version, 1);
    assert.ok(Array.isArray(manifest.configs) && manifest.configs.length >= 2);
    for (const entry of manifest.configs) {
      for (const target of Object.values(entry)) {
        assert.ok(fs.existsSync(path.join(REPO_ROOT, target)), `Manifest target ${target} missing`);
      }
    }
  });

  it("builds a thin SolidJS 2.0 ESLint flat config without Biome rule overlap", () => {
    const mockSolid = {
      plugins: { solid: { rules: {} } },
      rules: { "solid/reactivity": "error", "solid/no-destructure": "error" },
      languageOptions: { parserOptions: { ecmaVersion: "latest" } },
    };
    const mockParser = { parseForESLint() {} };

    const flat = createSolidEslintConfig({
      files: ["src/**/*.tsx"],
      ignores: ["dist/**"],
      rules: { "solid/jsx-no-undef": "error" },
      solid: mockSolid,
      parser: mockParser,
    });

    assert.equal(flat.length, 2);
    assert.deepEqual(flat[0], { ignores: ["dist/**"] });
    assert.deepEqual(flat[1].files, ["src/**/*.tsx"]);
    assert.equal(flat[1].languageOptions.parser, mockParser);
    assert.equal(flat[1].languageOptions.parserOptions.ecmaFeatures.jsx, true);
    assert.equal(flat[1].rules["solid/reactivity"], "error");
    assert.equal(flat[1].rules["solid/jsx-no-undef"], "error");
  });

  it("builds dependency-cruiser config with default rules and custom layers", () => {
    const cfg = createDepcruiseConfig({
      layers: [
        {
          name: "db-no-services",
          from: "^src/db/",
          cannotImport: ["^src/services/"],
        },
      ],
    });
    const names = cfg.forbidden.map((r) => r.name);
    assert.deepEqual(names, ["no-circular", "not-to-unresolvable", "no-orphans", "db-no-services"]);
    assert.equal(cfg.options.tsPreCompilationDeps, true);
  });

  it("validates portfolio manifest (10 active repos) and audit helpers", () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "configs/portfolio.json"), "utf8")
    );
    assert.equal(manifest.repos.length, 10);
    assert.equal(extractTag("github:padgett-andrew/workflows#v2.0.0"), "v2.0.0");
    assert.deepEqual(
      extractWorkflowRefs("uses: padgett-andrew/workflows/.github/workflows/cf-verify.yml@v2\n"),
      ["v2"]
    );
    const padgettServer = manifest.repos.find((r) => r.name === "padgett-server");
    assert.deepEqual(resolveNodeVersionPaths(padgettServer), [
      ".node-version",
      "stacks/padgett-home/.node-version",
    ]);
    assert.deepEqual(resolveNodeVersionPaths({ nodeVersionFile: "custom/.node-version" }), [
      "custom/.node-version",
    ]);
    const md = formatAuditMarkdown(manifest, [
      {
        name: "weather",
        tier: 1,
        node: "`24`",
        workflows: "`@v2`",
        standards: "`v2.0.0`",
        design: "`v1.5.0`",
        status: "ok",
      },
    ]);
    assert.match(md, /\| `weather` \| T1 \|/);
  });

  it("resolves biome-manifest.json and legacy ./biome via real Biome 2.6.11 when available", (t) => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "biome-resolve-test-"));
    try {
      const res = execFileSync("npx", ["--yes", "@biomejs/biome@2.6.11", "--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (!res.includes("2.6.11")) {
        t.skip("Biome 2.6.11 unavailable");
        return;
      }

      fs.mkdirSync(path.join(workDir, "node_modules/@apadgett"), { recursive: true });
      fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
      fs.symlinkSync(REPO_ROOT, path.join(workDir, "node_modules/@apadgett/standards"));
      fs.writeFileSync(path.join(workDir, ".gitignore"), "node_modules/\n");
      fs.writeFileSync(
        path.join(workDir, "src/sample.ts"),
        "export function double(n: number): number {\n  return n * 2;\n}\n"
      );

      for (const extendsSpec of [
        ["@apadgett/standards/configs/base", "@apadgett/standards/configs/worker"],
        ["@apadgett/standards/biome"],
      ]) {
        fs.writeFileSync(
          path.join(workDir, "biome.json"),
          JSON.stringify({
            $schema: "https://biomejs.dev/schemas/2.6.11/schema.json",
            extends: extendsSpec,
            files: { includes: ["src/**"] },
          })
        );
        const inspect = execFileSync(
          "npx",
          ["--yes", "@biomejs/biome@2.6.11", "inspect", "config"],
          { cwd: workDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
        );
        assert.match(inspect, /biome\.base\.json/);
        execFileSync("npx", ["--yes", "@biomejs/biome@2.6.11", "check", "src/sample.ts"], {
          cwd: workDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      }
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });
});
