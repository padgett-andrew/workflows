import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createSolidEslintConfig } from "../configs/eslint-solid.config.mjs";
import {
  auditRepo,
  extractHealthEndpoints,
  extractTag,
  extractWorkflowRefs,
  formatAuditMarkdown,
  readPackageDepTags,
  resolveNodeVersionPaths,
} from "../scripts/portfolio-audit.mjs";
import { runChecks } from "../src/check/index.mjs";

const require = createRequire(import.meta.url);
const { createDepcruiseConfig } = require("../configs/depcruise.base.cjs");

const REPO_ROOT = path.resolve(".");

describe("shared config presets & package manifest", () => {
  it("parses all JSON presets cleanly and aligns versions across package.json, portfolio.json, and .node-version", () => {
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

    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    const portfolio = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "configs/portfolio.json"), "utf8")
    );
    const nodeVersion = fs.readFileSync(path.join(REPO_ROOT, ".node-version"), "utf8").trim();

    assert.equal(pkg.version, "2.4.0");
    assert.ok(pkg.files.includes("skills"), "package.json#files must include skills");
    assert.equal(portfolio.expectedStandardsTag, `v${pkg.version}`);
    assert.equal(portfolio.expectedNodeMajor, nodeVersion);
    assert.equal(portfolio.expectedDesignTag, "v1.7.0");
    assert.equal(portfolio.expectedDecisionEngineTag, "engine-v1.1.0");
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

  it("configures Renovate to exempt padgett-andrew/workflows from digest pinning and track pinned tools", () => {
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

    assert.ok(Array.isArray(renovate.customManagers) && renovate.customManagers.length >= 4);
    const trackedDeps = new Set(renovate.customManagers.map((m) => m.depNameTemplate));
    for (const dep of [
      "gitleaks/gitleaks",
      "rhysd/actionlint",
      "golangci/golangci-lint",
      "@biomejs/biome",
    ]) {
      assert.ok(trackedDeps.has(dep), `Renovate customManagers should track ${dep}`);
    }

    // Verify customManager regexes compile and match actual repo files
    const samples = [
      ["gitleaks/gitleaks", ".github/actions/gitleaks-scan/action.yml"],
      ["rhysd/actionlint", ".github/actions/actionlint-scan/action.yml"],
      ["mvdan/sh", ".github/workflows/ops-verify.yml"],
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

  it("aligns gitleaks, golangci, ruff reference configs and ensures templates/ARCHITECTURE.md passes docs check", () => {
    const gitleaks = fs.readFileSync(path.join(REPO_ROOT, "configs/gitleaks.toml"), "utf8");
    assert.match(gitleaks, /\\\.env\\\.\(example\|template\|sample\)/);
    assert.match(gitleaks, /\\\.dev\\\.vars\\\.\(example\|template\|sample\)/);

    const golangci = fs.readFileSync(path.join(REPO_ROOT, "configs/golangci.base.yml"), "utf8");
    assert.match(golangci, /lines:\s*120/);
    assert.match(golangci, /statements:\s*60/);
    assert.match(golangci, /min-complexity:\s*4/);

    const ruff = fs.readFileSync(path.join(REPO_ROOT, "configs/ruff.base.toml"), "utf8");
    assert.match(ruff, /line-length\s*=\s*115/);
    assert.match(ruff, /"PLR0911"/);
    assert.match(ruff, /max-args\s*=\s*8/);
    assert.match(ruff, /max-statements\s*=\s*60/);

    const clippy = fs.readFileSync(path.join(REPO_ROOT, "configs/clippy.base.toml"), "utf8");
    assert.match(clippy, /cognitive-complexity-threshold\s*=\s*20/);
    assert.match(clippy, /too-many-lines-threshold\s*=\s*120/);
    assert.match(clippy, /allow-expect-in-tests\s*=\s*true/);
    assert.match(clippy, /allow-unwrap-in-tests\s*=\s*true/);

    // Copy templates/ARCHITECTURE.md into a fresh consumer dir with standard src/ & tests/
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

  it("validates portfolio manifest schema and hardened audit helpers", () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "configs/portfolio.json"), "utf8")
    );
    assert.equal(typeof manifest.owner, "string");
    assert.ok(manifest.owner.length > 0, "manifest.owner must be non-empty");
    assert.ok(
      Array.isArray(manifest.repos) && manifest.repos.length > 0,
      "manifest.repos must be a non-empty array"
    );

    const seenNames = new Set();
    for (const repo of manifest.repos) {
      assert.equal(typeof repo.name, "string");
      assert.ok(repo.name.length > 0, "repo.name must be non-empty");
      assert.equal(seenNames.has(repo.name), false, `Duplicate repo entry: ${repo.name}`);
      seenNames.add(repo.name);
      assert.ok(repo.tier === 1 || repo.tier === 2, `${repo.name} must define tier 1 or 2`);
      assert.equal(
        typeof repo.stack === "string" && repo.stack.length > 0,
        true,
        `${repo.name} must define a non-empty stack`
      );
      for (const flag of [
        "usesNode",
        "usesDesign",
        "usesStandards",
        "usesDecisionEngine",
        "usesWorkflows",
      ]) {
        assert.equal(typeof repo[flag], "boolean", `${repo.name} must define boolean ${flag}`);
      }
      assert.ok(Array.isArray(repo.packageDirs), `${repo.name} must define packageDirs array`);
      assert.equal(
        typeof repo.verifyCommand === "string" && repo.verifyCommand.length > 0,
        true,
        `${repo.name} must define a non-empty verifyCommand`
      );
      if (repo.health !== undefined) {
        const entries = Array.isArray(repo.health) ? repo.health : [repo.health];
        assert.ok(entries.length > 0, `${repo.name}.health must not be empty`);
        for (const entry of entries) {
          assert.match(entry.url, /^https:\/\//, `${repo.name} health url must use https://`);
        }
      }
    }

    const endpoints = extractHealthEndpoints(manifest);
    assert.ok(endpoints.length > 0, "extractHealthEndpoints should return enabled endpoints");
    for (const endpoint of endpoints) {
      assert.equal(typeof endpoint.name, "string");
      assert.match(endpoint.url, /^https:\/\//);
      assert.equal(typeof endpoint.expected_json_field, "string");
      assert.equal(typeof endpoint.expected_json_values, "string");
    }

    const syntheticHealthManifest = {
      repos: [
        {
          name: "demo-site",
          health: { url: "https://site.example.com/" },
        },
        {
          name: "demo-suite",
          health: [
            { name: "demo-web", url: "https://suite.example.com/" },
            {
              name: "demo-api",
              url: "https://api.suite.example.com/readyz",
              expectedJsonField: "status",
              expectedJsonValues: "ok,ready,healthy",
            },
          ],
        },
        {
          name: "demo-disabled",
          health: {
            url: "https://disabled.example.com/api/health",
            enabled: false,
            expectedJsonField: "status",
            expectedJsonValues: "ok,healthy",
          },
        },
      ],
    };
    assert.deepEqual(extractHealthEndpoints(syntheticHealthManifest), [
      {
        name: "demo-site",
        url: "https://site.example.com/",
        expected_json_field: "",
        expected_json_values: "ok,healthy",
      },
      {
        name: "demo-web",
        url: "https://suite.example.com/",
        expected_json_field: "",
        expected_json_values: "ok,healthy",
      },
      {
        name: "demo-api",
        url: "https://api.suite.example.com/readyz",
        expected_json_field: "status",
        expected_json_values: "ok,ready,healthy",
      },
    ]);

    const reenabled = extractHealthEndpoints({
      repos: [
        {
          name: "demo-disabled",
          health: {
            url: "https://disabled.example.com/api/health",
            enabled: true,
            expectedJsonField: "status",
            expectedJsonValues: "ok,healthy",
          },
        },
      ],
    });
    assert.deepEqual(reenabled, [
      {
        name: "demo-disabled",
        url: "https://disabled.example.com/api/health",
        expected_json_field: "status",
        expected_json_values: "ok,healthy",
      },
    ]);

    assert.equal(extractTag("github:padgett-andrew/workflows#v2.2.1"), "v2.2.1");
    assert.deepEqual(
      extractWorkflowRefs(
        [
          "# uses: padgett-andrew/workflows/.github/workflows/cf-verify.yml@v1",
          "uses: padgett-andrew/workflows/.github/workflows/cf-verify.yml@v2 # was @v1",
        ].join("\n")
      ),
      ["v2"]
    );
    assert.deepEqual(
      extractWorkflowRefs("uses: my.org/workflows/.github/workflows/ci.yml@v2\n", "my.org"),
      ["v2"]
    );
    assert.deepEqual(
      extractWorkflowRefs("uses: myXorg/workflows/.github/workflows/ci.yml@v2\n", "my.org"),
      []
    );

    assert.deepEqual(resolveNodeVersionPaths({ packageDirs: ["apps/web"] }), [
      ".node-version",
      "apps/web/.node-version",
    ]);
    assert.deepEqual(
      resolveNodeVersionPaths({ nodeVersionFile: "frontend/.node-version", packageDirs: ["."] }),
      ["frontend/.node-version"]
    );

    // Test multi-packageDir drift & API error vs 404 distinction via mock client
    const mockClient = {
      checkRepoAccess: () => ({ status: "ok" }),
      listWorkflowFiles: () => ({ status: "ok", files: [".github/workflows/ci.yml"] }),
      fetchFile: (_owner, _repo, filePath) => {
        if (filePath === ".node-version") return { status: "ok", content: "24\n" };
        if (filePath === ".github/workflows/ci.yml") {
          return {
            status: "ok",
            content: "uses: padgett-andrew/workflows/.github/workflows/cf-verify.yml@v2\n",
          };
        }
        if (filePath === "package.json") {
          return {
            status: "ok",
            content: JSON.stringify({
              devDependencies: { "@apadgett/standards": "github:padgett-andrew/workflows#v2.2.1" },
            }),
          };
        }
        if (filePath === "sub/package.json") {
          return {
            status: "ok",
            content: JSON.stringify({
              devDependencies: { "@apadgett/standards": "github:padgett-andrew/workflows#v2.2.0" },
            }),
          };
        }
        return { status: "not_found" };
      },
    };

    const multiDirRepo = {
      name: "demo-mono",
      tier: 1,
      usesNode: true,
      usesWorkflows: true,
      usesStandards: true,
      usesDesign: false,
      packageDirs: [".", "sub"],
    };
    const depTags = readPackageDepTags(
      "padgett-andrew",
      multiDirRepo,
      "@apadgett/standards",
      mockClient
    );
    assert.deepEqual(depTags.tags, ["v2.2.0", "v2.2.1"]);

    const row = auditRepo(manifest, multiDirRepo, mockClient);
    assert.equal(row.drifted, true);
    assert.equal(row.errored, false);
    assert.equal(row.status, "drift: standards");

    const errorClient = {
      checkRepoAccess: () => ({ status: "ok" }),
      listWorkflowFiles: () => ({ status: "error", message: "HTTP 500" }),
      fetchFile: () => ({ status: "error", message: "HTTP 403 rate limit" }),
    };
    const errRow = auditRepo(manifest, multiDirRepo, errorClient);
    assert.equal(errRow.errored, true);
    assert.equal(errRow.node, "api-error");
    assert.equal(errRow.workflows, "api-error");
    assert.equal(errRow.standards, "api-error");

    const md = formatAuditMarkdown(manifest, [row]);
    assert.match(md, /\| `demo-mono` \| T1 \|/);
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
