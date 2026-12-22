import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { countLines, formatIssue, runChecks } from "../src/check/index.mjs";

const CLI_PATH = path.resolve("bin/padgett-check.mjs");

function makeTempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "padgett-check-test-"));
}

function writeFile(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function linesOf(count, trailingNewline = true) {
  const body = Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n");
  return trailingNewline ? `${body}\n` : body;
}

describe("padgett-check: sizes", () => {
  it("counts lines reliably with or without trailing newline", () => {
    assert.equal(countLines(""), 0);
    assert.equal(countLines("a"), 1);
    assert.equal(countLines("a\n"), 1);
    assert.equal(countLines("a\nb"), 2);
    assert.equal(countLines("a\r\nb\r\n"), 2);
  });

  it("enforces 400-line target warning, 750-line ceiling, CSS & scripts coverage, and allowlist ratchet", () => {
    const dir = makeTempRepo();
    try {
      writeFile(dir, "src/ok.ts", linesOf(100));
      writeFile(dir, "src/warn.css", linesOf(420, false));
      writeFile(dir, "scripts/huge.mjs", linesOf(760, false));
      writeFile(dir, "src/legacy-ok.ts", linesOf(800));
      writeFile(dir, "src/legacy-grown.ts", linesOf(810));
      writeFile(dir, "src/legacy-stale.ts", linesOf(300));
      writeFile(dir, "src/legacy-expired.ts", linesOf(780));
      writeFile(dir, "src/gen/ignored.ts", linesOf(900));
      writeFile(
        dir,
        "standards.json",
        JSON.stringify({
          sizes: {
            exclude: ["src/gen/**"],
            allowlist: {
              "src/legacy-ok.ts": { maxLines: 820, expires: "2099-01-01" },
              "src/legacy-grown.ts": { maxLines: 800, expires: "2099-01-01" },
              "src/legacy-stale.ts": { maxLines: 800, expires: "2099-01-01" },
              "src/legacy-expired.ts": { maxLines: 800, expires: "2020-01-01" },
            },
          },
        })
      );

      const report = runChecks({ cwd: dir, checks: ["sizes"], now: new Date("2026-12-18") });
      assert.equal(report.ok, false);
      assert.equal(report.results[0].checkedCount, 7);

      const byFile = new Map(report.issues.map((i) => [i.file, i]));
      assert.equal(byFile.has("src/ok.ts"), false);
      assert.equal(byFile.has("src/legacy-ok.ts"), false);
      assert.equal(byFile.get("src/warn.css")?.ruleId, "FILE_SIZE_TARGET");
      assert.equal(byFile.get("src/warn.css")?.severity, "warn");
      assert.equal(byFile.get("scripts/huge.mjs")?.ruleId, "FILE_SIZE_CEILING");
      assert.equal(byFile.get("scripts/huge.mjs")?.severity, "error");
      assert.equal(byFile.get("src/legacy-grown.ts")?.ruleId, "FILE_SIZE_ALLOWLIST_EXCEEDED");
      assert.equal(byFile.get("src/legacy-stale.ts")?.ruleId, "FILE_SIZE_ALLOWLIST_STALE");
      assert.equal(byFile.get("src/legacy-expired.ts")?.ruleId, "FILE_SIZE_ALLOWLIST_EXPIRED");

      const formatted = formatIssue(byFile.get("scripts/huge.mjs"));
      assert.match(formatted, /^\[FILE_SIZE_CEILING\] scripts\/huge\.mjs:760 — .+ -> .+ -> .+$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("padgett-check: hygiene", () => {
  it("flags git-tracked secrets, Node/Docker mismatch, and stale/missing Wrangler settings", () => {
    const dir = makeTempRepo();
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      writeFile(dir, ".env", "SECRET=1\n");
      writeFile(dir, ".env.example", "SECRET=REPLACE_WITH_SECRET\n");
      writeFile(dir, ".dev.vars", "TOKEN=1\n");
      writeFile(dir, ".dev.vars.example", "TOKEN=DEMO\n");
      writeFile(dir, "keys/tls.pem", "key\n");
      writeFile(dir, "data/app.sqlite", "db\n");
      writeFile(dir, "service-account-prod.json", "{}\n");
      writeFile(dir, ".node-version", "24\n");
      writeFile(dir, "Dockerfile", "FROM node:22-alpine AS builder\nWORKDIR /app\n");
      writeFile(
        dir,
        "wrangler.jsonc",
        '{\n  "name": "demo",\n  "compatibility_date": "2025-02-01"\n}\n'
      );
      writeFile(dir, "standards.json", JSON.stringify({ hygiene: { requirePreviewUrls: true } }));

      execFileSync("git", ["add", "."], { cwd: dir });

      const report = runChecks({ cwd: dir, checks: ["hygiene"] });
      assert.equal(report.ok, false);

      const ruleIds = new Set(report.issues.map((i) => i.ruleId));
      assert.ok(ruleIds.has("HYGIENE_FORBIDDEN_FILE"));
      assert.ok(ruleIds.has("HYGIENE_NODE_DOCKER_MISMATCH"));
      assert.ok(ruleIds.has("HYGIENE_WRANGLER_COMPAT_DATE"));
      assert.ok(ruleIds.has("HYGIENE_WRANGLER_PREVIEW_URLS"));

      const forbiddenFiles = report.issues
        .filter((i) => i.ruleId === "HYGIENE_FORBIDDEN_FILE")
        .map((i) => i.file)
        .sort();
      assert.deepEqual(forbiddenFiles, [
        ".dev.vars",
        ".env",
        "data/app.sqlite",
        "keys/tls.pem",
        "service-account-prod.json",
      ]);

      const dockerIssue = report.issues.find((i) => i.ruleId === "HYGIENE_NODE_DOCKER_MISMATCH");
      assert.equal(dockerIssue.line, 1);
      const compatIssue = report.issues.find((i) => i.ruleId === "HYGIENE_WRANGLER_COMPAT_DATE");
      assert.equal(compatIssue.line, 3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("padgett-check: docs", () => {
  it("verifies backticked repo paths, npm scripts, and Make targets while ignoring globs & fences", () => {
    const dir = makeTempRepo();
    try {
      writeFile(dir, "src/app.ts", "export const ok = true;\n");
      writeFile(dir, "package.json", JSON.stringify({ scripts: { verify: "echo ok" } }));
      writeFile(dir, "Makefile", "check:\n\techo ok\n");
      writeFile(
        dir,
        "AGENTS.md",
        [
          "# Standards",
          "- Real file: `src/app.ts` and glob `src/<slug>/*.ts` and `src/...`",
          "- Broken file: `src/missing.ts`",
          "- Good scripts: `npm run verify`, `make check`",
          "- Bad scripts: `npm run ghost`, `make phantom`",
          "```bash",
          "# Fenced snippet with `src/not-checked.ts` and `npm run ignored`",
          "```",
        ].join("\n")
      );
      writeFile(dir, ".agents/skills/deploy/SKILL.md", "Check `scripts/nope.sh` before release.\n");

      const report = runChecks({ cwd: dir, checks: ["docs"] });
      assert.equal(report.ok, false);
      assert.equal(report.errorCount, 4);

      const summary = report.issues.map((i) => `${i.ruleId}@${i.file}:${i.line}`);
      assert.deepEqual(summary, [
        "DOCS_BROKEN_PATH@.agents/skills/deploy/SKILL.md:1",
        "DOCS_BROKEN_PATH@AGENTS.md:3",
        "DOCS_UNKNOWN_NPM_SCRIPT@AGENTS.md:5",
        "DOCS_UNKNOWN_MAKE_TARGET@AGENTS.md:5",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("padgett-check: migrations", () => {
  it("guards Drizzle and Goose Up sections while allowing Goose Down drops and safe-migration annotations", () => {
    const dir = makeTempRepo();
    try {
      writeFile(dir, "drizzle/0001_grandfathered.sql", "DROP TABLE old_legacy;\n");
      writeFile(
        dir,
        "drizzle/0002_safe.sql",
        "-- safe-migration: column removed in v1.4\nALTER TABLE users DROP COLUMN legacy;\n"
      );
      writeFile(dir, "drizzle/0003_missing_reason.sql", "-- safe-migration:\nDROP TABLE temp;\n");
      writeFile(
        dir,
        "drizzle/0004_bad.sql",
        [
          "-- comment mentioning DROP TABLE should be ignored",
          "ALTER TABLE accounts ALTER COLUMN balance TYPE numeric(18,2);",
          "TRUNCATE TABLE audit_log;",
        ].join("\n")
      );
      writeFile(
        dir,
        "backend/migrations/00001_init.sql",
        [
          "-- +goose Up",
          "CREATE TABLE meals (id uuid PRIMARY KEY);",
          "",
          "-- +goose Down",
          "DROP TABLE IF EXISTS meals;",
        ].join("\n")
      );
      writeFile(
        dir,
        "backend/migrations/00002_bad_up.sql",
        [
          "-- +goose Up",
          "ALTER TABLE meals DROP COLUMN notes;",
          "",
          "-- +goose Down",
          "ALTER TABLE meals ADD COLUMN notes text;",
        ].join("\n")
      );
      writeFile(
        dir,
        "standards.json",
        JSON.stringify({ migrations: { grandfatheredMaxPrefix: { drizzle: 1 } } })
      );

      const report = runChecks({ cwd: dir, checks: ["migrations"] });
      assert.equal(report.ok, false);

      const found = report.issues.map((i) => `${i.ruleId}@${i.file}:${i.line}`);
      assert.deepEqual(found, [
        "MIGRATION_MISSING_REASON@drizzle/0003_missing_reason.sql:1",
        "MIGRATION_DESTRUCTIVE_SQL@drizzle/0004_bad.sql:2",
        "MIGRATION_DESTRUCTIVE_SQL@drizzle/0004_bad.sql:3",
        "MIGRATION_DESTRUCTIVE_SQL@backend/migrations/00002_bad_up.sql:2",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not cross SQL statement boundaries and respects Goose header safe-migration annotations", () => {
    const dir = makeTempRepo();
    try {
      writeFile(
        dir,
        "drizzle/0005_benign_multi_stmt.sql",
        [
          "ALTER TABLE events ALTER COLUMN title SET NOT NULL;",
          "ALTER TABLE events ADD COLUMN type text;",
        ].join("\n")
      );
      writeFile(
        dir,
        "backend/migrations/00003_safe_header.sql",
        [
          "-- safe-migration: legacy column removed after v2 rollout",
          "  -- +goose Up",
          "ALTER TABLE meals DROP COLUMN deprecated_flag;",
          "  -- +goose Down",
          "ALTER TABLE meals ADD COLUMN deprecated_flag boolean;",
        ].join("\n")
      );

      const report = runChecks({ cwd: dir, checks: ["migrations"] });
      assert.equal(report.ok, true);
      assert.equal(report.errorCount, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("padgett-check: hygiene & sizes edge cases", () => {
  it("ignores commented Wrangler directives and non-Node hyphenated Docker images", () => {
    const dir = makeTempRepo();
    try {
      writeFile(dir, ".node-version", "24\n");
      writeFile(
        dir,
        "Dockerfile",
        [
          "FROM ghcr.io/org/my-node:1 AS custom",
          "FROM docker.io/library/node:24-alpine@sha256:deadbeef AS runtime",
        ].join("\n")
      );
      writeFile(
        dir,
        "wrangler.jsonc",
        [
          "{",
          '  // "compatibility_date": "2024-01-01",',
          '  "compatibility_date": "2026-11-01",',
          '  // "preview_urls": true',
          "}",
        ].join("\n")
      );
      writeFile(
        dir,
        "wrangler.toml",
        [
          '# compatibility_date = "2024-01-01"',
          'compatibility_date = "2026-11-01"',
          "# preview_urls = true",
        ].join("\n")
      );
      writeFile(dir, "standards.json", JSON.stringify({ hygiene: { requirePreviewUrls: true } }));

      const report = runChecks({ cwd: dir, checks: ["hygiene"] });
      assert.equal(report.ok, false);
      const ids = report.issues.map((i) => `${i.ruleId}@${i.file}`);
      assert.deepEqual(ids, [
        "HYGIENE_WRANGLER_PREVIEW_URLS@wrangler.jsonc",
        "HYGIENE_WRANGLER_PREVIEW_URLS@wrangler.toml",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects non-positive or NaN size limits instead of silently bypassing checks", () => {
    const dir = makeTempRepo();
    try {
      writeFile(dir, "src/ok.ts", "export const a = 1;\n");
      assert.throws(
        () =>
          runChecks({
            cwd: dir,
            checks: ["sizes"],
            overrides: { sizes: { hardLimit: Number.NaN } },
          }),
        /Invalid hardLimit/
      );
      assert.throws(
        () =>
          runChecks({
            cwd: dir,
            checks: ["sizes"],
            overrides: { sizes: { targetLimit: 0 } },
          }),
        /Invalid targetLimit/
      );
      assert.throws(() =>
        execFileSync(process.execPath, [CLI_PATH, "--sizes", "--hard-limit", "abc", "--cwd", dir], {
          stdio: "pipe",
        })
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("padgett-check CLI", () => {
  it("runs cleanly with --json and --sizes override flags", () => {
    const out = execFileSync(
      process.execPath,
      [
        CLI_PATH,
        "--all",
        "--roots",
        "src,bin,scripts",
        "--target-limit",
        "350",
        "--hard-limit",
        "400",
        "--json",
      ],
      { encoding: "utf8" }
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.errorCount, 0);
  });
});
