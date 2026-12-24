import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  assertJsonField,
  DEFAULT_SKIP_SECRET_KEYS,
  exportBuildEnvToFile,
  extractTomlVarKeys,
  maskSecretValue,
  prepareDeploySecrets,
  readWranglerVarKeys,
  runCommandWithSecrets,
  stripJsonTrailingCommas,
  validateEnvKey,
} from "../scripts/cf-env-secrets.mjs";

const SCRIPT_PATH = path.resolve("scripts/cf-env-secrets.mjs");

function makeTmpDir(prefix = "cf-env-secrets-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("cf-env-secrets: build env export & scoped secret execution", () => {
  it("exports non-secret build env vars with random heredoc delimiters and blocks unsafe keys", () => {
    const tmp = makeTmpDir();
    try {
      const envFile = path.join(tmp, "github_env");
      fs.writeFileSync(envFile, "", "utf8");
      const count = exportBuildEnvToFile({
        rawJson: JSON.stringify({
          PUBLIC_SITE_URL: "https://example.com",
          MULTILINE_NOTE: "line1\nline2",
          EMPTY_SKIP: "",
          NULL_SKIP: null,
        }),
        envFilePath: envFile,
      });
      assert.equal(count, 2);
      const written = fs.readFileSync(envFile, "utf8");
      assert.match(written, /PUBLIC_SITE_URL<<EOF_[0-9a-f]{32}\nhttps:\/\/example\.com\nEOF_/);
      assert.match(written, /MULTILINE_NOTE<<EOF_[0-9a-f]{32}\nline1\nline2\nEOF_/);
      assert.equal(written.includes("EMPTY_SKIP"), false);

      assert.throws(() => validateEnvKey("PATH"), /Refusing unsafe/);
      assert.throws(() => validateEnvKey("NODE_OPTIONS"), /Refusing unsafe/);
      assert.throws(() => validateEnvKey("GITHUB_ENV"), /Refusing unsafe/);
      assert.throws(() => validateEnvKey("BAD-KEY"), /Refusing unsafe/);
      assert.throws(
        () => exportBuildEnvToFile({ rawJson: '["not-object"]', envFilePath: envFile }),
        /must be a JSON object/
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("runs commands with scoped secrets masked per line and strips raw JSON env var from child", () => {
    const masked = [];
    let captured = null;
    const status = runCommandWithSecrets({
      command: "echo ok",
      secretsJson: JSON.stringify({
        API_KEY: "super-secret-value\nshort\nsecond-secret-line",
        EMPTY_VAL: "",
      }),
      secretsEnvKey: "BUILD_SECRETS_JSON",
      baseEnv: { EXISTING: "1", BUILD_SECRETS_JSON: "should-be-removed" },
      log: (line) => masked.push(line),
      spawn: (cmd, args, opts) => {
        captured = { cmd, args, opts };
        return { status: 0 };
      },
    });
    assert.equal(status, 0);
    assert.deepEqual(masked, [
      "::add-mask::super-secret-value",
      "::add-mask::short",
      "::add-mask::second-secret-line",
    ]);
    assert.equal(captured.cmd, "bash");
    assert.equal(captured.opts.env.API_KEY, "super-secret-value\nshort\nsecond-secret-line");
    assert.equal("BUILD_SECRETS_JSON" in captured.opts.env, false);

    const shortMasks = [];
    maskSecretValue("abc\ndefg", (line) => shortMasks.push(line));
    assert.deepEqual(shortMasks, ["::add-mask::defg"]);

    assert.throws(
      () =>
        runCommandWithSecrets({
          command: "echo ok",
          secretsJson: JSON.stringify({ LD_PRELOAD: "/evil.so" }),
          spawn: () => ({ status: 0 }),
        }),
      /Refusing unsafe/
    );
  });
});

describe("cf-env-secrets: Wrangler JSONC & TOML [vars] extraction", () => {
  it("strips JSON trailing commas outside strings without corrupting string literals", () => {
    const cleaned = stripJsonTrailingCommas('{"a": "keep, }", "arr": [1, 2, ], "b": 3,}');
    assert.deepEqual(JSON.parse(cleaned), { a: "keep, }", arr: [1, 2], b: 3 });
  });

  it("reads Wrangler JSONC top-level and environment-scoped vars while ignoring other envs", () => {
    const tmp = makeTmpDir();
    try {
      fs.writeFileSync(
        path.join(tmp, "wrangler.jsonc"),
        [
          "{",
          "  // Top-level vars",
          '  "vars": { "PUBLIC_URL": "https://example.com", "FEATURE_FLAG": "1", },',
          '  "env": {',
          '    "staging": { "vars": { "STAGE_ONLY": "true", } },',
          '    "production": { "vars": { "PROD_ONLY": "true" } }',
          "  }",
          "}",
        ].join("\n"),
        "utf8"
      );
      const keys = readWranglerVarKeys({ cwd: tmp, wranglerEnv: "staging" });
      assert.deepEqual([...keys].sort(), ["FEATURE_FLAG", "PUBLIC_URL", "STAGE_ONLY"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("extracts Wrangler TOML [vars], [env.<name>.vars], dotted vars.*, and inline tables while ignoring multiline string contents", () => {
    const toml = [
      'name = "demo-worker"',
      'vars.DOTTED_TOP = "1"',
      "",
      "[vars]",
      'PUBLIC_HOST = "https://example.com" # inline comment',
      '"QUOTED_KEY" = "yes"',
      "MULTILINE = '''",
      'FAKE_INSIDE_MULTILINE = "nope"',
      "'''",
      "",
      "[[kv_namespaces]]",
      'binding = "CACHE"',
      "",
      "[env.staging]",
      'vars = { INLINE_A = "x,y", INLINE_B = "z" }',
      "",
      '[env."staging".vars]',
      'STAGING_VAR = "enabled"',
      "",
      "[env.production.vars]",
      'PROD_ONLY = "ignored-in-staging"',
    ].join("\n");

    const stagingKeys = extractTomlVarKeys(toml, "staging");
    assert.deepEqual([...stagingKeys].sort(), [
      "DOTTED_TOP",
      "INLINE_A",
      "INLINE_B",
      "MULTILINE",
      "PUBLIC_HOST",
      "QUOTED_KEY",
      "STAGING_VAR",
    ]);

    const tmp = makeTmpDir();
    try {
      fs.writeFileSync(path.join(tmp, "wrangler.toml"), toml, "utf8");
      const fromDisk = readWranglerVarKeys({ cwd: tmp, wranglerEnv: "production" });
      assert.ok(fromDisk.has("PUBLIC_HOST"));
      assert.ok(fromDisk.has("PROD_ONLY"));
      assert.equal(fromDisk.has("STAGING_VAR"), false);
      assert.equal(fromDisk.has("FAKE_INSIDE_MULTILINE"), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("emits a warning instead of failing silently when Wrangler JSONC is malformed", () => {
    const tmp = makeTmpDir();
    try {
      fs.writeFileSync(path.join(tmp, "wrangler.jsonc"), "{ invalid json", "utf8");
      const warnings = [];
      const keys = readWranglerVarKeys({ cwd: tmp, warn: (msg) => warnings.push(msg) });
      assert.equal(keys.size, 0);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /Could not parse Wrangler config/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("cf-env-secrets: prepareDeploySecrets & assertJsonField", () => {
  it("fetches Doppler secrets, excludes Wrangler TOML vars & CI keys, merges DEPLOY_SECRETS_JSON, and writes 0600 file", async () => {
    const tmp = makeTmpDir();
    try {
      fs.writeFileSync(path.join(tmp, "wrangler.toml"), '[vars]\nPUBLIC_MODE = "edge"\n', "utf8");
      const secretsFile = path.join(tmp, "secrets.json");
      const masks = [];
      let authHeader = "";

      const result = await prepareDeploySecrets({
        cwd: tmp,
        dopplerToken: "dp.st.test-token",
        dopplerExcludeKeys: "MANUAL_SKIP, other_skip",
        deploySecretsJson: JSON.stringify({
          RUNTIME_SECRET: "override-value",
          EXTRA_SECRET: "extra-secret-1234",
        }),
        secretsFile,
        log: (line) => masks.push(line),
        fetchImpl: async (_url, opts) => {
          authHeader = opts.headers.Authorization;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              DOPPLER_PROJECT: "demo",
              CLOUDFLARE_API_TOKEN: "skip-cf-token",
              PUBLIC_MODE: "skip-wrangler-var",
              MANUAL_SKIP: "skip-explicit",
              OTHER_SKIP: "skip-case-insensitive",
              DATABASE_URL: "postgres://user:pass@db.example/app",
              RUNTIME_SECRET: "original-value",
            }),
          };
        },
      });

      assert.equal(authHeader, "Bearer dp.st.test-token");
      assert.deepEqual(result.keys, ["DATABASE_URL", "EXTRA_SECRET", "RUNTIME_SECRET"]);
      const written = JSON.parse(fs.readFileSync(secretsFile, "utf8"));
      assert.deepEqual(written, {
        DATABASE_URL: "postgres://user:pass@db.example/app",
        RUNTIME_SECRET: "override-value",
        EXTRA_SECRET: "extra-secret-1234",
      });
      assert.equal(fs.statSync(secretsFile).mode & 0o777, 0o600);
      assert.ok(masks.includes("::add-mask::override-value"));
      assert.equal(
        [...DEFAULT_SKIP_SECRET_KEYS].some((k) => k.startsWith("PORTFOLIO_")),
        false
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when DOPPLER_TOKEN yields zero eligible secrets after filtering", async () => {
    await assert.rejects(
      () =>
        prepareDeploySecrets({
          dopplerToken: "dp.st.empty",
          log: () => {},
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({ DOPPLER_CONFIG: "prd", CLOUDFLARE_API_TOKEN: "tok" }),
          }),
        }),
      /refusing to deploy to avoid clearing live Worker secrets/
    );
  });

  it("verifies nested JSON fields safely and rejects prototype keys via CLI and API", () => {
    const tmp = makeTmpDir();
    try {
      const bodyFile = path.join(tmp, "health.json");
      fs.writeFileSync(bodyFile, JSON.stringify({ status: "ok", checks: { db: "healthy" } }));

      assert.equal(
        assertJsonField({
          bodyFile,
          expectedField: "checks.db",
          expectedValues: "ok,healthy",
        }).ok,
        true
      );
      assert.equal(
        assertJsonField({
          bodyFile,
          expectedField: "__proto__.toString",
          expectedValues: "function",
        }).ok,
        false
      );

      execFileSync(process.execPath, [SCRIPT_PATH, "assert-json-field"], {
        env: {
          ...process.env,
          BODY_FILE: bodyFile,
          EXPECTED_FIELD: "status",
          EXPECTED_VALUES: "ok,healthy",
        },
        stdio: "pipe",
      });

      assert.throws(() =>
        execFileSync(process.execPath, [SCRIPT_PATH, "assert-json-field"], {
          env: {
            ...process.env,
            BODY_FILE: bodyFile,
            EXPECTED_FIELD: "status",
            EXPECTED_VALUES: "degraded",
          },
          stdio: "pipe",
        })
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
