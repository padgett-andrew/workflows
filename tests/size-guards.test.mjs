import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  countLogicalLines,
  runChecks,
  stripRustInlineTests,
  validateConfig,
} from "../src/check/index.mjs";

const CLI_PATH = path.resolve("bin/padgett-check.mjs");

function makeTempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "padgett-size-guards-"));
}

function writeFile(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
}

function commitAll(dir, msg) {
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", msg], { cwd: dir });
}

function runCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? ""),
    };
  }
}

describe("padgett-check: logical-line counting & Rust inline-test exclusion", () => {
  it("ignores blank lines and comments across TS, CSS, Python, and Astro without breaking on strings or regexes", () => {
    const tsSample = [
      "// Leading comment",
      "/* Block",
      "   comment */",
      "",
      'const url = "https://example.com//not-a-comment";',
      "const re = /\\/\\*not a block comment\\*\\//;",
      "function check() { return /https:\\/\\//; }",
      "export const x = 1; // trailing comment still counts as code",
      "",
    ].join("\n");
    assert.equal(countLogicalLines(tsSample, ".ts"), 4);

    const cssSample = [
      "/* Header comment",
      " * multiline",
      " */",
      "",
      ".card {",
      '  content: "/* inside string */";',
      "  color: red;",
      "}",
    ].join("\n");
    assert.equal(countLogicalLines(cssSample, ".css"), 4);

    const pySample = [
      '"""Module docstring',
      "spans multiple lines",
      '"""',
      "# comment",
      "",
      "def greet(name: str) -> str:",
      '    """Single-line docstring."""',
      '    sql = """',
      "    # inside assigned string still counts",
      "    SELECT 1",
      '    """',
      "    return name + sql",
    ].join("\n");
    assert.equal(countLogicalLines(pySample, ".py"), 6);

    const astroSample = [
      "---",
      "// frontmatter comment",
      "const title = 'hi';",
      "---",
      "<!-- HTML comment -->",
      "{/* JSX comment */}",
      "<h1>{title}</h1>",
    ].join("\n");
    assert.equal(countLogicalLines(astroSample, ".astro"), 2);
  });

  it("excludes Rust #[cfg(test)] inline modules (handling raw strings, char literals, lifetimes, nested comments, and external mod tests;)", () => {
    const rustSample = [
      "/// Doc comment on public fn",
      "pub fn parse<'a, 'b>(input: &'a str, _other: &'b str) -> &'a str {",
      "    let brace = '{';",
      '    let raw = r#"#[cfg(test)] mod fake { }"#;',
      "    /* nested /* comment */ still comment */",
      "    let _ = (brace, raw);",
      "    input",
      "}",
      "",
      "#[cfg(test)]",
      "mod external_tests;",
      "",
      "pub fn after_external() -> usize { 1 }",
      "",
      "#[cfg(test)]",
      "#[allow(clippy::unwrap_used)]",
      "mod tests {",
      "    use super::*;",
      "    #[test]",
      "    fn tricky_tokens() {",
      '        let s = r#"{{{ }"#;',
      "        let c = '}';",
      "        /* /* } */ */",
      '        assert_eq!(parse("a", "b"), "a");',
      "        assert!(!s.is_empty() && c == '}');",
      "    }",
      "}",
      "",
      "pub fn after_inline_tests() -> usize { 2 }",
    ].join("\n");

    const stripped = stripRustInlineTests(rustSample);
    assert.ok(stripped.includes("pub fn parse"));
    assert.ok(stripped.includes("pub fn after_external"));
    assert.ok(stripped.includes("pub fn after_inline_tests"));
    assert.equal(stripped.includes("fn tricky_tokens"), false);

    assert.equal(countLogicalLines(rustSample, ".rs"), 8);
    assert.ok(countLogicalLines(rustSample, ".rs", { ignoreInlineTests: false }) > 18);
  });

  it("allows a 1400-raw-line Rust file with 500 prod lines + 800 inline test lines + docs under default .rs budgets", () => {
    const dir = makeTempRepo();
    try {
      const prodLines = Array.from({ length: 500 }, (_, i) => `pub fn f_${i}() -> usize { ${i} }`);
      const docLines = Array.from({ length: 100 }, (_, i) => `/// doc line ${i}`);
      const testLines = [
        "#[cfg(test)]",
        "mod tests {",
        ...Array.from({ length: 797 }, (_, i) => `    #[test] fn t_${i}() { assert_eq!(1, 1); }`),
        "}",
      ];
      const fullRust = [...docLines, ...prodLines, ...testLines].join("\n");
      assert.equal(fullRust.split("\n").length, 1400);

      writeFile(dir, "src/engine.rs", `${fullRust}\n`);
      const logicalReport = runChecks({ cwd: dir, checks: ["sizes"] });
      assert.equal(logicalReport.ok, true);
      assert.equal(logicalReport.warningCount, 0);

      const rawReport = runChecks({
        cwd: dir,
        checks: ["sizes"],
        overrides: { sizes: { countMode: "raw" } },
      });
      assert.equal(rawReport.ok, false);
      assert.equal(rawReport.issues[0].ruleId, "FILE_SIZE_CEILING");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("padgett-check: append-growth guard, permanent allowlists, and extensionLimits", () => {
  it("blocks large appends onto already-oversized files while allowing surgical edits, small-file growth, and brand-new files", () => {
    const dir = makeTempRepo();
    try {
      initGitRepo(dir);
      const mkLines = (n, prefix = "const x") =>
        Array.from({ length: n }, (_, i) => `${prefix}_${i} = ${i};`).join("\n");

      writeFile(dir, "src/surgical.ts", `${mkLines(450, "const s")}\n`);
      writeFile(dir, "src/appended.ts", `${mkLines(450, "const a")}\n`);
      writeFile(dir, "src/small-grow.ts", `${mkLines(50, "const g")}\n`);
      commitAll(dir, "base");

      // Surgical +30 lines on existing 450L file -> soft warn only
      writeFile(dir, "src/surgical.ts", `${mkLines(480, "const s")}\n`);
      // Append dump +120 lines on existing 450L file -> FILE_SIZE_APPEND_GROWTH error
      writeFile(dir, "src/appended.ts", `${mkLines(570, "const a")}\n`);
      // Growing a small 50L file by +200 lines to 250L (still <= 400 target) -> clean pass
      writeFile(dir, "src/small-grow.ts", `${mkLines(250, "const g")}\n`);
      // Brand new 520L file (not in base) -> soft warn only (under 750 ceiling)
      writeFile(dir, "src/brand-new.ts", `${mkLines(520, "const n")}\n`);

      const report = runChecks({
        cwd: dir,
        checks: ["sizes"],
        overrides: { sizes: { baseRef: "HEAD", maxGrowthLines: 100 } },
      });
      assert.equal(report.ok, false);

      const byFile = new Map(report.issues.map((i) => [i.file, i]));
      assert.equal(byFile.has("src/small-grow.ts"), false);
      assert.equal(byFile.get("src/surgical.ts")?.ruleId, "FILE_SIZE_TARGET");
      assert.equal(byFile.get("src/brand-new.ts")?.ruleId, "FILE_SIZE_TARGET");
      assert.equal(byFile.get("src/appended.ts")?.ruleId, "FILE_SIZE_APPEND_GROWTH");
      assert.equal(byFile.get("src/appended.ts")?.severity, "error");

      // Auto-detects GITHUB_BASE_REF when ref exists, and gracefully skips when ref is unfetched
      const ghAuto = runChecks({
        cwd: dir,
        checks: ["sizes"],
        env: { GITHUB_BASE_REF: "main" },
      });
      assert.equal(ghAuto.ok, false);
      assert.ok(ghAuto.issues.some((i) => i.ruleId === "FILE_SIZE_APPEND_GROWTH"));

      const ghShallow = runChecks({
        cwd: dir,
        checks: ["sizes"],
        env: { GITHUB_BASE_REF: "unfetched-branch" },
      });
      assert.equal(ghShallow.ok, true);

      // Explicit invalid --base reports FILE_SIZE_BASE_REF_INVALID
      const badBase = runCli(["--sizes", "--base=no-such-ref", `--cwd=${dir}`, "--json"]);
      assert.equal(badBase.status, 1);
      assert.ok(
        JSON.parse(badBase.stdout).issues.some((i) => i.ruleId === "FILE_SIZE_BASE_REF_INVALID")
      );

      // Disabling growth guard via --max-growth=off allows the run without growth error
      const growthOff = runCli([
        "--sizes",
        "--base=HEAD",
        "--max-growth=off",
        `--cwd=${dir}`,
        "--json",
      ]);
      assert.equal(growthOff.status, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports permanent cohesive allowlist entries (requiring a reason) and custom extensionLimits", () => {
    assert.ok(
      validateConfig({
        sizes: { allowlist: { "src/schema.ts": { maxLines: 1200, permanent: true } } },
      }).some((e) => e.includes("reason must be a non-empty string"))
    );
    assert.ok(
      validateConfig({
        sizes: { extensionLimits: { ".rs": { targetLimit: 900, hardLimit: 800 } } },
      }).some((e) => e.includes("targetLimit must be <= hardLimit"))
    );

    const dir = makeTempRepo();
    try {
      writeFile(dir, "src/schema.ts", `${"export const t = 1;\n".repeat(900)}`);
      writeFile(dir, "src/catalog.ts", `${"export const c = 1;\n".repeat(1250)}`);
      writeFile(dir, "src/custom.ts", `${"export const k = 1;\n".repeat(520)}`);
      writeFile(
        dir,
        "standards.json",
        JSON.stringify({
          sizes: {
            extensionLimits: {
              ".ts": { targetLimit: 500, hardLimit: 600 },
            },
            allowlist: {
              "src/schema.ts": {
                maxLines: 1200,
                permanent: true,
                reason: "Declarative Drizzle schema tables",
              },
              "src/catalog.ts": {
                maxLines: 1200,
                permanent: true,
                reason: "Static reference catalog",
              },
            },
          },
        })
      );

      const report = runChecks({ cwd: dir, checks: ["sizes"], now: new Date("2030-01-01") });
      assert.equal(report.ok, false);
      const byFile = new Map(report.issues.map((i) => [i.file, i]));
      assert.equal(byFile.has("src/schema.ts"), false);
      assert.equal(byFile.get("src/catalog.ts")?.ruleId, "FILE_SIZE_ALLOWLIST_EXCEEDED");
      assert.equal(byFile.get("src/custom.ts")?.ruleId, "FILE_SIZE_TARGET");

      // CLI --target-limit / --hard-limit overrides extensionLimits
      const cliOverride = runCli([
        "--sizes",
        "--target-limit=400",
        "--hard-limit=500",
        `--cwd=${dir}`,
        "--json",
      ]);
      assert.equal(cliOverride.status, 1);
      const parsed = JSON.parse(cliOverride.stdout);
      assert.ok(
        parsed.issues.some((i) => i.file === "src/custom.ts" && i.ruleId === "FILE_SIZE_CEILING")
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
