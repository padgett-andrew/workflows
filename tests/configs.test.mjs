import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createSolidEslintConfig } from "../configs/eslint-solid.config.mjs";
import { runChecks } from "../src/check/index.mjs";

const require = createRequire(import.meta.url);
const { createDepcruiseConfig } = require("../configs/depcruise.base.cjs");

const REPO_ROOT = path.resolve(".");

describe("shared config presets & package manifest", () => {
  it("parses all JSON presets cleanly, aligns package version 2.5.0, and confirms retired/dead presets are absent", () => {
    const jsonFiles = [
      "package.json",
      "biome-manifest.json",
      "renovate.json",
      "standards.json",
      "configs/biome.base.json",
      "configs/biome-worker.json",
      "configs/tsconfig.solid.json",
      "configs/renovate.json",
    ];
    for (const rel of jsonFiles) {
      const parsed = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"));
      assert.equal(typeof parsed, "object", `${rel} must be a JSON object`);
    }

    for (const removed of [
      "configs/portfolio.json",
      "configs/tsconfig.base.json",
      "configs/tsconfig.astro.json",
      "configs/clippy.base.toml",
      "configs/ruff.base.toml",
      "configs/golangci.base.yml",
    ]) {
      assert.equal(
        fs.existsSync(path.join(REPO_ROOT, removed)),
        false,
        `${removed} should be removed from public workflows`
      );
    }

    const solidTsconfig = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "configs/tsconfig.solid.json"), "utf8")
    );
    assert.equal(solidTsconfig.extends, undefined, "tsconfig.solid.json must be self-contained");
    assert.equal(solidTsconfig.compilerOptions.strict, true);
    assert.equal(solidTsconfig.compilerOptions.jsxImportSource, "@solidjs/web");

    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    const nodeVersion = fs.readFileSync(path.join(REPO_ROOT, ".node-version"), "utf8").trim();

    assert.equal(pkg.version, "2.5.0");
    assert.equal(nodeVersion, "24");
    assert.ok(pkg.files.includes("skills"), "package.json#files must include skills");
    assert.match(pkg.peerDependencies["dependency-cruiser"], /\^18\.0\.0/);
  });

  it("declares valid Node ESM exports and Biome 2.6.11 manifest parity", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    assert.equal(pkg.name, "@apadgett/standards");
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
    assert.equal(pkg.exports["./tsconfig/solid"], "./configs/tsconfig.solid.json");
    assert.equal(pkg.exports["./tsconfig/base"], undefined);
    assert.equal(pkg.exports["./tsconfig/astro"], undefined);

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

    const biomeBase = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "configs/biome.base.json"), "utf8")
    );
    const biomeWorker = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "configs/biome-worker.json"), "utf8")
    );
    const ciYaml = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
    assert.equal(biomeBase.$schema, "https://biomejs.dev/schemas/2.6.11/schema.json");
    assert.equal(biomeWorker.$schema, biomeBase.$schema);
    assert.ok(ciYaml.includes("@biomejs/biome@2.6.11"));
    assert.equal(biomeBase.linter.rules.a11y.useSemanticElements, undefined);
    assert.equal(biomeBase.linter.rules.complexity.noExcessiveCognitiveComplexity.level, "error");
    assert.equal(
      biomeBase.linter.rules.complexity.noExcessiveCognitiveComplexity.options.maxAllowedComplexity,
      20
    );
    assert.equal(biomeBase.linter.rules.complexity.noExcessiveLinesPerFunction.level, "warn");
    assert.equal(
      biomeBase.linter.rules.complexity.noExcessiveLinesPerFunction.options.maxLines,
      150
    );
    assert.equal(
      biomeBase.linter.rules.complexity.noExcessiveLinesPerFunction.options.skipIifes,
      true
    );
    const tsxOverride = biomeBase.overrides.find((o) => o.includes.includes("**/*.tsx"));
    assert.equal(tsxOverride?.linter?.rules?.complexity?.noExcessiveLinesPerFunction, "off");
    assert.ok(biomeWorker.overrides[0].includes.includes("src/node/**"));
  });

  it("configures Renovate to track @apadgett/decision-engine, exempt workflows from digest pinning, and omit SHA256-breaking regex managers", () => {
    const renovate = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "configs/renovate.json"), "utf8")
    );
    assert.equal(renovate.minimumReleaseAge, "3 days");

    const wfRule = renovate.packageRules.find(
      (r) =>
        r.pinDigests === false &&
        Array.isArray(r.matchPackageNames) &&
        r.matchPackageNames.some((p) => p.includes("padgett-andrew") && p.includes("workflows"))
    );
    assert.ok(wfRule, "configs/renovate.json must disable pinDigests for padgett-andrew/workflows");
    assert.equal(wfRule.minimumReleaseAge, null);

    const internalRule = renovate.packageRules.find(
      (r) => r.groupName === "padgett internal packages"
    );
    assert.ok(internalRule, "Missing internal package group rule");
    for (const pkgName of [
      "@apadgett/design",
      "@apadgett/standards",
      "@apadgett/decision-engine",
    ]) {
      assert.ok(
        internalRule.matchPackageNames.includes(pkgName),
        `Internal group must include ${pkgName}`
      );
    }

    const minorPatchRule = renovate.packageRules.find(
      (r) => r.groupName === "{{manager}} minor & patch updates"
    );
    assert.ok(
      minorPatchRule?.excludePackageNames?.includes("@apadgett/decision-engine"),
      "Routine minor/patch group must exclude @apadgett/decision-engine"
    );

    const trackedDeps = new Set(renovate.customManagers.map((m) => m.depNameTemplate));
    for (const broken of ["gitleaks/gitleaks", "rhysd/actionlint", "mvdan/sh"]) {
      assert.equal(
        trackedDeps.has(broken),
        false,
        `Renovate customManagers must not regex-bump SHA256-verified tool ${broken}`
      );
    }

    const samples = [
      ["golangci/golangci-lint", ".github/workflows/go-verify.yml"],
      ["@biomejs/biome", "configs/biome.base.json"],
    ];
    for (const [dep, relFile] of samples) {
      const mgr = renovate.customManagers.find((m) => m.depNameTemplate === dep);
      assert.ok(mgr, `Missing customManager for ${dep}`);
      const content = fs.readFileSync(path.join(REPO_ROOT, relFile), "utf8");
      const matched = mgr.matchStrings.some((pat) => new RegExp(pat).test(content));
      assert.ok(matched, `customManager for ${dep} failed to match ${relFile}`);
    }
  });

  it("aligns gitleaks config and ensures templates/ARCHITECTURE.md passes docs check", () => {
    const gitleaks = fs.readFileSync(path.join(REPO_ROOT, "configs/gitleaks.toml"), "utf8");
    assert.match(gitleaks, /\\\.env\\\.\(example\|template\|sample\)/);
    assert.match(gitleaks, /\\\.dev\\\.vars\\\.\(example\|template\|sample\)/);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "template-arch-test-"));
    try {
      for (const dir of [
        "src/routes",
        "src/services",
        "src/db",
        "src/providers",
        "tests/invariants",
      ]) {
        fs.mkdirSync(path.join(tmp, dir), { recursive: true });
      }
      fs.copyFileSync(
        path.join(REPO_ROOT, "templates/ARCHITECTURE.md"),
        path.join(tmp, "ARCHITECTURE.md")
      );
      const report = runChecks({ cwd: tmp, checks: ["docs"] });
      assert.equal(
        report.ok,
        true,
        `Template tripped docs check: ${JSON.stringify(report.issues)}`
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("builds a thin SolidJS 2.0 ESLint flat config and preserves jsx: true across ecmaFeatures merges", () => {
    const mockSolid = {
      plugins: { solid: { rules: {} } },
      rules: { "solid/reactivity": "error", "solid/no-destructure": "error" },
      languageOptions: {
        parserOptions: {
          ecmaVersion: "latest",
          ecmaFeatures: { impliedStrict: true },
        },
      },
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
    assert.equal(flat[1].languageOptions.parserOptions.ecmaFeatures.impliedStrict, true);
    assert.equal(flat[1].rules["solid/reactivity"], "error");
    assert.equal(flat[1].rules["solid/jsx-no-undef"], "error");
  });

  it("builds dependency-cruiser config with unresolvableAllowlist, orphanExclusions, and string cannotImport", () => {
    const cfg = createDepcruiseConfig({
      unresolvableAllowlist: ["^astro:", "^virtual:"],
      orphanExclusions: "^src/server/worker\\.ts$",
      layers: [
        {
          name: "db-no-services",
          from: "^src/db/",
          cannotImport: "^src/services/",
        },
      ],
    });
    const names = cfg.forbidden.map((r) => r.name);
    assert.deepEqual(names, ["no-circular", "not-to-unresolvable", "no-orphans", "db-no-services"]);

    const unresolvable = cfg.forbidden.find((r) => r.name === "not-to-unresolvable");
    assert.deepEqual(unresolvable.to.pathNot, ["^astro:", "^virtual:"]);

    const orphans = cfg.forbidden.find((r) => r.name === "no-orphans");
    assert.ok(orphans.from.pathNot.includes("^src/server/worker\\.ts$"));

    const layer = cfg.forbidden.find((r) => r.name === "db-no-services");
    assert.equal(layer.to.path, "^src/services/");
    assert.match(layer.comment, /\^src\/services\//);
    assert.equal(cfg.options.tsPreCompilationDeps, true);
  });

  it("resolves biome-manifest.json and legacy ./biome via real Biome 2.6.11 (offline-safe locally, strict in CI)", (t) => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "biome-resolve-test-"));
    try {
      const localBin = path.resolve("../padgett-design/node_modules/.bin/biome");
      const useLocal = fs.existsSync(localBin);
      const bin = useLocal ? localBin : "npx";
      const prefixArgs = useLocal ? [] : ["--yes", "@biomejs/biome@2.6.11"];

      let versionOut = "";
      try {
        versionOut = execFileSync(bin, [...prefixArgs, "--version"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        if (process.env.CI === "true") throw err;
        t.skip("Biome 2.6.11 unavailable offline");
        return;
      }

      if (!versionOut.includes("2.6.11")) {
        if (process.env.CI === "true") {
          assert.fail(`Expected Biome 2.6.11 in CI, got: ${versionOut}`);
        }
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
        const inspect = execFileSync(bin, [...prefixArgs, "inspect", "config"], {
          cwd: workDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        assert.match(inspect, /biome\.base\.json/);
        execFileSync(bin, [...prefixArgs, "check", "src/sample.ts"], {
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
