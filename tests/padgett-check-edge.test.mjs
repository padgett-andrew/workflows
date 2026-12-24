import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { globToRegExp, toPosix } from "../src/check/glob.mjs";
import {
  formatGithubAnnotation,
  maskSqlCommentsAndStrings,
  runChecks,
  validateConfig,
} from "../src/check/index.mjs";

const CLI_PATH = path.resolve("bin/padgett-check.mjs");

function makeTempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "padgett-edge-test-"));
}

function writeFile(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: res.status ?? 1,
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? ""),
  };
}

describe("padgett-check: CLI & config hardening", () => {
  it("validates --cwd existence, rejects prototype keys, enforces targetLimit<=hardLimit, and supports --flag=value, --strict, and --json errors", () => {
    const missing = runCli(["--cwd", "/tmp/definitely-does-not-exist-padgett-check"]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /does not exist/i);

    const jsonErr = runCli(["--cwd=/tmp/definitely-does-not-exist-padgett-check", "--json"]);
    assert.equal(jsonErr.status, 1);
    const parsedErr = JSON.parse(jsonErr.stdout);
    assert.equal(parsedErr.ok, false);
    assert.match(parsedErr.error, /does not exist/i);

    const proto = runCli(["toString"]);
    assert.equal(proto.status, 1);
    assert.match(proto.stderr, /Unknown flag "toString"/);

    const flagAsVal = runCli(["--cwd", "-h"]);
    assert.equal(flagAsVal.status, 1);
    assert.match(flagAsVal.stderr, /Missing value for --cwd/);

    const emptyRoots = runCli(["--sizes", "--roots", ""]);
    assert.equal(emptyRoots.status, 1);

    const help = runCli(["--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /--workflows/);
    assert.match(help.stdout, /--strict/);

    const dir = makeTempRepo();
    try {
      writeFile(
        dir,
        "src/ok.ts",
        "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n"
      );
      const inverted = runCli([
        "--sizes",
        "--target-limit=450",
        "--hard-limit=400",
        `--cwd=${dir}`,
      ]);
      assert.equal(inverted.status, 1);
      assert.match(inverted.stderr, /targetLimit \(450\) must be <= hardLimit \(400\)/);

      const warnNormal = runCli([
        "--sizes",
        "--roots=src",
        "--target-limit=2",
        "--hard-limit=5",
        `--cwd=${dir}`,
        "--json",
      ]);
      assert.equal(warnNormal.status, 0);
      assert.equal(JSON.parse(warnNormal.stdout).warningCount, 1);

      const warnStrict = runCli([
        "--sizes",
        "--roots=src",
        "--target-limit=2",
        "--hard-limit=5",
        "--strict",
        `--cwd=${dir}`,
      ]);
      assert.equal(warnStrict.status, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates standards.json schema/types and supports additive sizes.extraExclude", () => {
    assert.ok(validateConfig("str").length > 0);
    assert.ok(validateConfig([]).length > 0);
    assert.ok(validateConfig({ size: {} }).some((e) => e.includes('Unknown top-level key "size"')));
    assert.ok(
      validateConfig({ sizes: { hard_limit: 300 } }).some((e) =>
        e.includes('Unknown key "sizes.hard_limit"')
      )
    );
    assert.ok(
      validateConfig({ sizes: { roots: "src" } }).some((e) =>
        e.includes("sizes.roots must be an array of strings")
      )
    );
    assert.ok(
      validateConfig({
        sizes: { allowlist: { "src/a.ts": { maxLines: 500, expires: "2026-02-31" } } },
      }).length > 0
    );

    const dir = makeTempRepo();
    try {
      writeFile(dir, "standards.json", JSON.stringify({ sizes: { roots: "src" } }));
      const badReport = runChecks({ cwd: dir, checks: ["sizes"] });
      assert.equal(badReport.ok, false);
      assert.equal(badReport.issues[0].ruleId, "STANDARDS_CONFIG_INVALID");

      writeFile(dir, "src/app.ts", "export const a = 1;\n");
      writeFile(dir, "src/gen/skip.ts", `${"x\n".repeat(600)}`);
      writeFile(dir, "dist/bundle.js", `${"x\n".repeat(600)}`);
      writeFile(dir, "standards.json", JSON.stringify({ sizes: { extraExclude: ["src/gen/**"] } }));
      const okReport = runChecks({ cwd: dir, checks: ["sizes"] });
      assert.equal(okReport.ok, true);
      assert.equal(okReport.results[0].checkedCount, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("padgett-check: sizes, format, and glob edge cases", () => {
  it("enforces path-boundary excludePrefixes, reports orphaned allowlist entries & missing explicit roots, and escapes GHA annotations", () => {
    const dir = makeTempRepo();
    try {
      writeFile(dir, "src/gen/auto.ts", `${"a\n".repeat(800)}`);
      writeFile(dir, "src/generator.ts", `${"a\n".repeat(770)}`);
      writeFile(dir, "src/legacy.ts", `${"a\n".repeat(780)}`);
      writeFile(
        dir,
        "standards.json",
        JSON.stringify({
          sizes: {
            roots: ["src", "missing-dir"],
            excludePrefixes: ["src/gen"],
            allowlist: {
              "./src/legacy.ts": 800,
              "src/deleted.ts": 800,
            },
          },
        })
      );

      const report = runChecks({ cwd: dir, checks: ["sizes"] });
      const byRule = new Map(report.issues.map((i) => [`${i.ruleId}@${i.file}`, i]));
      assert.ok(byRule.has("FILE_SIZE_MISSING_ROOT@missing-dir"));
      assert.ok(byRule.has("FILE_SIZE_CEILING@src/generator.ts"));
      assert.ok(byRule.has("FILE_SIZE_ALLOWLIST_ORPHAN@src/deleted.ts"));
      assert.equal(byRule.has("FILE_SIZE_CEILING@src/gen/auto.ts"), false);
      assert.equal(byRule.has("FILE_SIZE_CEILING@src/legacy.ts"), false);

      const ann = formatGithubAnnotation({
        ruleId: "TEST",
        severity: "error",
        file: "src/a,b:c%d.ts",
        line: 3,
        what: "w\n2",
        why: "y",
        fix: "f",
      });
      assert.ok(ann.startsWith("::error file=src/a%2Cb%3Ac%25d.ts,line=3::"));
      assert.ok(ann.includes("w%0A2"));
      assert.equal(toPosix("a\\b\\c.ts"), "a/b/c.ts");
      const braceRe = globToRegExp("src/**/*.{ts,tsx}");
      assert.equal(braceRe.test("src/ui/Card.tsx"), true);
      assert.equal(braceRe.test("src/ui/Card.css"), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("padgett-check: SQL tokenizer & migrations hardening", () => {
  it("handles strings containing comment tokens, optional-COLUMN drops/renames, multiline statements, and recursive Drizzle dirs", () => {
    const masked = maskSqlCommentsAndStrings(
      "SELECT 'http://x/--y', 'DROP TABLE x', E'it\\'s /* fine */'; DROP TABLE real_tbl;"
    );
    assert.ok(masked.includes("DROP TABLE real_tbl"));
    assert.equal(masked.includes("DROP TABLE x"), false);

    const dir = makeTempRepo();
    try {
      writeFile(dir, "drizzle/0001_init/migration.sql", "DROP TABLE legacy_init;\n");
      writeFile(
        dir,
        "drizzle/0002_hardened/migration.sql",
        [
          "INSERT INTO notes (body) VALUES ('DROP TABLE fake; -- not a comment');",
          "SELECT 'http://example.com/--x'; DROP TABLE real_users;",
          "ALTER TABLE users DROP legacy_col;",
          "ALTER TABLE users DROP CONSTRAINT fk_org;",
          "ALTER TABLE users ALTER COLUMN name DROP NOT NULL;",
          "ALTER TABLE users RENAME old_name TO new_name;",
          "ALTER TABLE users RENAME CONSTRAINT c1 TO c2;",
          "ALTER TABLE accounts",
          `  ALTER COLUMN ${"very_long_column_name_".repeat(5)}x`,
          "  SET DATA TYPE numeric(18,2);",
          "ALTER TABLE long_table_name",
          `  /* ${"comment padding ".repeat(10)} */`,
          "  RENAME TO renamed_table;",
        ].join("\n")
      );
      writeFile(
        dir,
        "standards.json",
        JSON.stringify({ migrations: { grandfatheredMaxPrefix: { "drizzle/": 1 } } })
      );

      const report = runChecks({ cwd: dir, checks: ["migrations"] });
      assert.equal(report.ok, false);
      assert.equal(report.results[0].checkedCount, 2);

      const lines = report.issues.map((i) => `${i.line}:${i.what}`);
      assert.equal(lines.length, 5);
      assert.match(lines[0], /^2:.*DROP TABLE/);
      assert.match(lines[1], /^3:.*DROP COLUMN/);
      assert.match(lines[2], /^6:.*RENAME COLUMN/);
      assert.match(lines[3], /^9:.*ALTER COLUMN \.\.\. TYPE/);
      assert.match(lines[4], /^11:.*ALTER TABLE \.\.\. RENAME TO/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("padgett-check: docs fences, markdown links, and monorepo packageDirs", () => {
  it("checks commands in bash/4-backtick fences, relative markdown links, dots in scripts, multi-target Makefiles, and packageDirs", () => {
    const dir = makeTempRepo();
    try {
      writeFile(dir, "docs/guide.md", "# Guide\n");
      writeFile(
        dir,
        "frontend/package.json",
        JSON.stringify({ scripts: { "build.prod": "vite build" } })
      );
      writeFile(dir, "Makefile", "lint verify:\n\techo ok\n");
      writeFile(
        dir,
        "standards.json",
        JSON.stringify({ docs: { packageDirs: [".", "frontend"] } })
      );
      writeFile(
        dir,
        "AGENTS.md",
        [
          "See [Guide](./docs/guide.md), [Missing](./docs/missing.md), and [Ext](https://example.com).",
          "Run ``npm run build.prod`` or `make lint` or `make verify`.",
          "````bash",
          "# comment mentioning npm run ignored",
          "npm run build.prod",
          "npm run missing.script",
          "make nonexistent-target",
          "````",
        ].join("\n")
      );

      const report = runChecks({ cwd: dir, checks: ["docs"] });
      assert.equal(report.ok, false);
      const found = report.issues.map((i) => `${i.ruleId}@${i.line}`);
      assert.deepEqual(found, [
        "DOCS_BROKEN_PATH@1",
        "DOCS_UNKNOWN_NPM_SCRIPT@6",
        "DOCS_UNKNOWN_MAKE_TARGET@7",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("padgett-check: hygiene, wrangler scoping, .npmrc, themeInitSync, and --workflows", () => {
  it("catches *.env, ARG/registry Dockerfiles, env.* Wrangler scoping, .npmrc allow-git=root, and theme-init drift", () => {
    const dir = makeTempRepo();
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      writeFile(dir, "scripts/health-watch.env", "SECRET=1\n");
      writeFile(dir, "scripts/health-watch.env.example", "SECRET=REPLACE_WITH_VALUE\n");
      writeFile(dir, ".node-version", "24\n");
      writeFile(
        dir,
        "Dockerfile",
        "ARG NODE_VERSION=22\nFROM public.ecr.aws/docker/library/node:${NODE_VERSION}-alpine\n"
      );
      writeFile(
        dir,
        "wrangler.jsonc",
        JSON.stringify(
          {
            name: "demo",
            compatibility_date: "2026-11-01",
            env: {
              production: {
                compatibility_date: "2025-01-01",
                preview_urls: true,
              },
            },
          },
          null,
          2
        )
      );
      writeFile(
        dir,
        "wrangler.toml",
        [
          'note = """',
          "# not a comment",
          '"""',
          'compatibility_date = "2026-11-01"',
          "[env.staging]",
          "preview_urls = true",
        ].join("\n")
      );
      writeFile(
        dir,
        "package.json",
        JSON.stringify({
          devDependencies: { "@apadgett/design": "github:padgett-andrew/padgett-design#v1.6.0" },
        })
      );
      writeFile(dir, "node_modules/@apadgett/design/src/theme-init.js", "/* canonical */\n");
      writeFile(dir, "public/theme-init.js", "/* drifted */\n");
      writeFile(
        dir,
        "standards.json",
        JSON.stringify({
          hygiene: {
            dockerfiles: ["Dockerfile"],
            wranglerFiles: ["wrangler.jsonc", "wrangler.toml"],
            minCompatibilityDate: "2026-11-01",
            requirePreviewUrls: true,
            themeInitSync: "public/theme-init.js",
          },
        })
      );
      execFileSync("git", ["add", "scripts/health-watch.env", "scripts/health-watch.env.example"], {
        cwd: dir,
      });

      const report = runChecks({ cwd: dir, checks: ["hygiene"] });
      assert.equal(report.ok, false);
      const ids = report.issues.map((i) => `${i.ruleId}@${i.file}`).sort();
      assert.deepEqual(ids, [
        "HYGIENE_FORBIDDEN_FILE@scripts/health-watch.env",
        "HYGIENE_NODE_DOCKER_MISMATCH@Dockerfile",
        "HYGIENE_NPMRC_ALLOW_GIT@.npmrc",
        "HYGIENE_THEME_INIT_SYNC@public/theme-init.js",
        "HYGIENE_WRANGLER_COMPAT_DATE@wrangler.jsonc",
        "HYGIENE_WRANGLER_PREVIEW_URLS@wrangler.jsonc",
        "HYGIENE_WRANGLER_PREVIEW_URLS@wrangler.toml",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces --workflows rules (SHA+comment pins, permissions, timeouts, injection, and duplicate dep bots)", () => {
    const dir = makeTempRepo();
    try {
      writeFile(dir, ".github/dependabot.yml", "version: 2\n");
      writeFile(dir, "renovate.json", "{}\n");
      writeFile(
        dir,
        ".github/workflows/bad.yml",
        [
          "name: Bad",
          "on: push",
          "jobs:",
          "  build:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - uses: actions/checkout@v4",
          "      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce",
          "      - uses: padgett-andrew/workflows/.github/actions/gitleaks-scan@v1",
          "      - if: secrets.FOO != ''",
          "        run: |",
          "          echo ${{ github.event.issue.title }}",
          "          echo ${{ inputs.bad_input }}",
          "  caller:",
          "    uses: padgett-andrew/workflows/.github/workflows/cf-verify.yml@v2",
        ].join("\n")
      );

      const report = runChecks({ cwd: dir, checks: ["workflows"] });
      assert.equal(report.ok, false);
      const rules = report.issues.map((i) => i.ruleId).sort();
      assert.deepEqual(rules, [
        "WORKFLOW_DUPLICATE_DEP_BOT",
        "WORKFLOW_MISSING_PERMISSIONS",
        "WORKFLOW_MISSING_TIMEOUT",
        "WORKFLOW_PIN_COMMENT_MISSING",
        "WORKFLOW_RUN_EXPRESSION_INJECTION",
        "WORKFLOW_RUN_EXPRESSION_INJECTION",
        "WORKFLOW_SECRETS_IN_IF",
        "WORKFLOW_UNPINNED_ACTION",
        "WORKFLOW_UNPINNED_ACTION",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles - run: | sibling env, step-level timeout-minutes, and single-line nested JSONC preview_urls accurately", () => {
    const dir = makeTempRepo();
    try {
      writeFile(
        dir,
        ".github/workflows/edge.yml",
        [
          "name: Edge",
          "on: workflow_call",
          "permissions:",
          "  contents: read",
          "jobs:",
          "  safe_run:",
          "    runs-on: ubuntu-latest",
          "    timeout-minutes: 10",
          "    steps:",
          "      - run: |",
          '          echo "$VAL"',
          "        env:",
          "          VAL: ${{ inputs.foo }}",
          "  step_timeout_only:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - name: Slow step",
          "        timeout-minutes: 5",
          "        run: echo ok",
        ].join("\n")
      );
      writeFile(
        dir,
        "wrangler-nested.jsonc",
        '{"compatibility_date": "2026-11-01", "env": { "staging": { "preview_urls": true } }}\n'
      );
      writeFile(
        dir,
        "wrangler-top.jsonc",
        '{"compatibility_date": "2026-11-01", "preview_urls": true}\n'
      );
      writeFile(
        dir,
        "standards.json",
        JSON.stringify({
          hygiene: {
            wranglerFiles: ["wrangler-nested.jsonc", "wrangler-top.jsonc"],
            minCompatibilityDate: "2026-11-01",
            requirePreviewUrls: true,
          },
        })
      );

      const wfReport = runChecks({ cwd: dir, checks: ["workflows"] });
      assert.deepEqual(
        wfReport.issues.map((i) => `${i.ruleId}@${i.line}`),
        ["WORKFLOW_MISSING_TIMEOUT@14"]
      );

      const hygReport = runChecks({ cwd: dir, checks: ["hygiene"] });
      assert.deepEqual(
        hygReport.issues.map((i) => `${i.ruleId}@${i.file}`),
        ["HYGIENE_WRANGLER_PREVIEW_URLS@wrangler-nested.jsonc"]
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips Rust target/ dir, catches github.head_ref and write-all permissions, handles PostgreSQL $$ blocks, fails loud in hygiene, and collapses noisy warnings", async () => {
    const { walkDir } = await import("../src/check/glob.mjs");
    const { formatIssuesForDisplay } = await import("../src/check/index.mjs");

    const dir = makeTempRepo();
    try {
      // 1. Rust target/ build directory skipped by walkDir
      writeFile(dir, "src/lib.rs", "pub fn ok() -> i32 { 1 }\n");
      writeFile(dir, "target/debug/build/huge.rs", `${"let x = 1;\n".repeat(1200)}`);
      const walked = walkDir(dir, dir).map((f) => f.rel);
      assert.deepEqual(walked, ["src/lib.rs"]);

      // 2. github.head_ref injection + top-level and job-level permissions: write-all
      writeFile(
        dir,
        ".github/workflows/unsafe.yml",
        [
          "name: Unsafe",
          "on: pull_request",
          "# permissions: write-all",
          "permissions: write-all",
          "jobs:",
          "  build:",
          "    runs-on: ubuntu-latest",
          "    timeout-minutes: 5",
          '    permissions: "write-all"',
          "    steps:",
          "      - run: echo ${{ github.head_ref }}",
        ].join("\n")
      );
      const wfReport = runChecks({ cwd: dir, checks: ["workflows"] });
      assert.deepEqual(
        wfReport.issues.map((i) => `${i.ruleId}@${i.line}`),
        [
          "WORKFLOW_WRITE_ALL_PERMISSIONS@4",
          "WORKFLOW_WRITE_ALL_PERMISSIONS@9",
          "WORKFLOW_RUN_EXPRESSION_INJECTION@11",
        ]
      );

      // 3. PostgreSQL $$ and $tag$ dollar-quoted blocks + double-quoted identifiers
      writeFile(
        dir,
        "drizzle/0001_plpgsql.sql",
        [
          "CREATE OR REPLACE FUNCTION cleanup_scratch() RETURNS void LANGUAGE plpgsql AS $$",
          "BEGIN",
          "  DROP TABLE IF EXISTS pg_temp.scratch;",
          "  TRUNCATE pg_temp.scratch;",
          "END;",
          "$$;",
          "DO $body$",
          "BEGIN",
          "  PERFORM $1;",
          "  EXECUTE 'DROP TABLE fake_inside_tag';",
          "END;",
          "$body$;",
          'ALTER TABLE "items$$v1" ADD COLUMN note text;',
          "ALTER TABLE real_table DROP COLUMN legacy_col;",
        ].join("\n")
      );
      const migReport = runChecks({ cwd: dir, checks: ["migrations"] });
      assert.deepEqual(
        migReport.issues.map((i) => `${i.ruleId}@${i.line}`),
        ["MIGRATION_DESTRUCTIVE_SQL@14"]
      );

      // 4. Hygiene fails loud on missing theme-init source and malformed package.json
      writeFile(dir, "package.json", "{ broken json");
      writeFile(dir, "public/theme-init.js", "/* local */\n");
      writeFile(
        dir,
        "standards.json",
        JSON.stringify({ hygiene: { themeInitSync: "public/theme-init.js" } })
      );
      const hygReport = runChecks({ cwd: dir, checks: ["hygiene"] });
      const hygRules = hygReport.issues.map((i) => i.ruleId).sort();
      assert.deepEqual(hygRules, [
        "HYGIENE_INVALID_PACKAGE_JSON",
        "HYGIENE_THEME_INIT_SOURCE_MISSING",
      ]);

      // 5. CLI warning collapsing in default mode vs exhaustive in --verbose and --strict
      const warnDir = makeTempRepo();
      try {
        for (let i = 1; i <= 8; i += 1) {
          writeFile(
            warnDir,
            `src/f${i}.ts`,
            "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n"
          );
        }
        const defaultRun = runCli([
          "--sizes",
          "--roots=src",
          "--target-limit=2",
          "--hard-limit=10",
          `--cwd=${warnDir}`,
        ]);
        assert.equal(defaultRun.status, 0);
        assert.match(defaultRun.stderr, /\.\.\. and 3 more \[FILE_SIZE_TARGET\] warning\(s\)/);
        assert.equal(
          (defaultRun.stderr.match(/\[FILE_SIZE_TARGET\] src\/f\d\.ts:/g) ?? []).length,
          5
        );

        const verboseRun = runCli([
          "--sizes",
          "--roots=src",
          "--target-limit=2",
          "--hard-limit=10",
          "--verbose",
          `--cwd=${warnDir}`,
        ]);
        assert.equal(verboseRun.status, 0);
        assert.equal(
          (verboseRun.stderr.match(/\[FILE_SIZE_TARGET\] src\/f\d\.ts:/g) ?? []).length,
          8
        );

        const strictRun = runCli([
          "--sizes",
          "--roots=src",
          "--target-limit=2",
          "--hard-limit=10",
          "--strict",
          `--cwd=${warnDir}`,
        ]);
        assert.equal(strictRun.status, 1);
        assert.equal(
          (strictRun.stderr.match(/\[FILE_SIZE_TARGET\] src\/f\d\.ts:/g) ?? []).length,
          8
        );

        // Errors are never collapsed even when many exist
        const manyErrors = Array.from({ length: 7 }, (_, i) => ({
          ruleId: "FILE_SIZE_CEILING",
          severity: "error",
          file: `src/e${i}.ts`,
          line: 900,
          what: "big",
          why: "why",
          fix: "fix",
        }));
        const formatted = formatIssuesForDisplay(manyErrors, { collapseWarnings: true });
        assert.equal(formatted.errors.length, 7);
      } finally {
        fs.rmSync(warnDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
