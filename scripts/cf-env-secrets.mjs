#!/usr/bin/env node
/**
 * Shared Cloudflare Worker deploy/preview environment & secret helper.
 * Replaces inline YAML heredocs in cf-deploy-core and cf-preview-core with
 * tested, zero-dependency Node logic supporting both JSONC and TOML Wrangler configs.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  extractTomlVarKeys,
  readWranglerVarKeys,
  stripJsonTrailingCommas,
} from "../src/check/wrangler.mjs";

export { extractTomlVarKeys, readWranglerVarKeys, stripJsonTrailingCommas };

export const VALID_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const BLOCKED_ENV_KEYS = Object.freeze(
  new Set([
    "PATH",
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "BASH_ENV",
    "ENV",
    "IFS",
    "GITHUB_ENV",
    "GITHUB_OUTPUT",
    "GITHUB_PATH",
  ])
);

export const DEFAULT_SKIP_SECRET_KEYS = Object.freeze(
  new Set([
    "GITHUB_TOKEN",
    "AGENT_GH_TOKEN",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "CLOUDFLARE_API_TOKEN",
    "CLOUDFLARE_ACCOUNT_ID",
    "BUILD_SECRETS_JSON",
    "PRE_DEPLOY_SECRETS_JSON",
    "DEPLOY_SECRETS_JSON",
    "DOPPLER_TOKEN",
  ])
);

const UNSAFE_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DOPPLER_DOWNLOAD_URL =
  "https://api.doppler.com/v3/configs/config/secrets/download?format=json";

const isEmptyValue = (v) => v === undefined || v === null || v === "";

export function validateEnvKey(key, context = "environment variable name") {
  if (!VALID_ENV_KEY.test(key) || BLOCKED_ENV_KEYS.has(key.toUpperCase())) {
    throw new Error(`Refusing unsafe ${context}: ${key}`);
  }
}

export function maskSecretValue(value, log = console.log) {
  for (const line of String(value).split(/\r?\n/)) {
    if (line.length >= 4) log(`::add-mask::${line}`);
  }
}

function parseJsonObject(raw, label) {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed;
}

export function exportBuildEnvToFile({ rawJson = "", envFilePath = "" } = {}) {
  if (!rawJson) return 0;
  const obj = parseJsonObject(rawJson, "build-env-json");
  let count = 0;
  for (const [k, v] of Object.entries(obj)) {
    validateEnvKey(k, "environment variable name");
    if (isEmptyValue(v)) continue;
    const delimiter = `EOF_${crypto.randomBytes(16).toString("hex")}`;
    fs.appendFileSync(envFilePath, `${k}<<${delimiter}\n${String(v)}\n${delimiter}\n`);
    count += 1;
  }
  return count;
}

export function runCommandWithSecrets({
  command,
  secretsJson = "",
  secretsEnvKey = "",
  baseEnv = process.env,
  log = console.log,
  spawn = spawnSync,
} = {}) {
  const childEnv = { ...baseEnv };
  if (secretsEnvKey) delete childEnv[secretsEnvKey];
  if (secretsJson) {
    const obj = parseJsonObject(secretsJson, secretsEnvKey || "secrets JSON");
    for (const [k, v] of Object.entries(obj)) {
      validateEnvKey(k, "secret env key");
      if (isEmptyValue(v)) continue;
      const str = String(v);
      maskSecretValue(str, log);
      childEnv[k] = str;
    }
  }
  const res = spawn("bash", ["-euo", "pipefail", "-c", command], {
    stdio: "inherit",
    env: childEnv,
  });
  return res.status ?? 1;
}

function buildSkipSet({ cwd, wranglerConfig, wranglerEnv, dopplerExcludeKeys, warn }) {
  const skip = new Set(DEFAULT_SKIP_SECRET_KEYS);
  for (const key of String(dopplerExcludeKeys || "").split(",")) {
    const trimmed = key.trim();
    if (trimmed) skip.add(trimmed.toUpperCase());
  }
  for (const key of readWranglerVarKeys({ cwd, wranglerConfig, wranglerEnv, warn })) {
    skip.add(key);
  }
  return skip;
}

async function fetchDopplerSecrets(token, fetchImpl, log) {
  const res = await fetchImpl(DOPPLER_DOWNLOAD_URL, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Failed to fetch secrets from Doppler (HTTP ${res.status})`);
  const payload = await res.json();
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Unexpected Doppler secrets payload (expected JSON object)");
  }
  const out = {};
  for (const [k, v] of Object.entries(payload)) {
    if (isEmptyValue(v)) continue;
    const str = String(v);
    maskSecretValue(str, log);
    out[k] = str;
  }
  return out;
}

function filterEligibleSecrets(merged, skip, log) {
  const filtered = {};
  for (const [k, v] of Object.entries(merged)) {
    const upper = k.toUpperCase();
    if (isEmptyValue(v) || skip.has(upper) || upper.startsWith("DOPPLER_")) continue;
    if (!VALID_ENV_KEY.test(k)) throw new Error(`Refusing invalid Worker secret key: ${k}`);
    const str = String(v);
    maskSecretValue(str, log);
    filtered[k] = str;
  }
  return filtered;
}

export async function prepareDeploySecrets({
  cwd = process.cwd(),
  wranglerConfig = "",
  wranglerEnv = "",
  dopplerToken = "",
  dopplerExcludeKeys = "",
  deploySecretsJson = "",
  secretsFile = "",
  fetchImpl = fetch,
  log = console.log,
  warn = console.warn,
} = {}) {
  const skip = buildSkipSet({ cwd, wranglerConfig, wranglerEnv, dopplerExcludeKeys, warn });
  const token = String(dopplerToken || "").trim();
  const merged = token ? await fetchDopplerSecrets(token, fetchImpl, log) : {};

  if (deploySecretsJson) {
    const raw = parseJsonObject(deploySecretsJson, "DEPLOY_SECRETS_JSON");
    for (const [k, v] of Object.entries(raw)) {
      if (!isEmptyValue(v)) merged[k] = String(v);
    }
  }

  const filtered = filterEligibleSecrets(merged, skip, log);
  const keys = Object.keys(filtered).sort();
  if (token && keys.length === 0) {
    throw new Error(
      "DOPPLER_TOKEN is set, but zero eligible runtime Worker secrets were returned after filtering; refusing to deploy to avoid clearing live Worker secrets."
    );
  }
  if (secretsFile && keys.length > 0) {
    fs.writeFileSync(secretsFile, JSON.stringify(filtered), { mode: 0o600 });
  }
  return { count: keys.length, keys };
}

export function assertJsonField({ bodyFile, expectedField, expectedValues = "ok,healthy" } = {}) {
  const data = JSON.parse(fs.readFileSync(bodyFile, "utf8"));
  const allowed = String(expectedValues)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  let actual = data;
  for (const key of String(expectedField).split(".")) {
    const validObj = actual !== null && typeof actual === "object";
    if (UNSAFE_JSON_KEYS.has(key) || !validObj || !Object.hasOwn(actual, key)) {
      actual = undefined;
      break;
    }
    actual = actual[key];
  }
  return { ok: allowed.includes(String(actual)), actual, allowed };
}

const CLI_HANDLERS = {
  "export-env": (_argv, env) => {
    exportBuildEnvToFile({ rawJson: env.BUILD_ENV_JSON || "", envFilePath: env.GITHUB_ENV || "" });
  },
  "run-with-secrets": (argv, env) => {
    const idx = argv.indexOf("--secrets-env");
    const secretsEnvKey = idx >= 0 ? (argv[idx + 1] ?? "") : "";
    const status = runCommandWithSecrets({
      command: env.CMD || "",
      secretsJson: secretsEnvKey ? env[secretsEnvKey] || "" : "",
      secretsEnvKey,
      baseEnv: env,
    });
    process.exit(status);
  },
  "prepare-secrets": async (_argv, env) => {
    await prepareDeploySecrets({
      cwd: process.cwd(),
      wranglerConfig: env.WRANGLER_CONFIG || "",
      wranglerEnv: env.WRANGLER_ENV || "",
      dopplerToken: env.DOPPLER_TOKEN || "",
      dopplerExcludeKeys: env.DOPPLER_EXCLUDE_KEYS || "",
      deploySecretsJson: env.DEPLOY_SECRETS_JSON || "",
      secretsFile: env.SECRETS_FILE || "",
    });
  },
  "assert-json-field": (_argv, env) => {
    const res = assertJsonField({
      bodyFile: env.BODY_FILE || "",
      expectedField: env.EXPECTED_FIELD || "",
      expectedValues: env.EXPECTED_VALUES || "",
    });
    if (!res.ok) {
      console.error(
        `Unexpected ${env.EXPECTED_FIELD}=${res.actual} (expected one of: ${res.allowed.join(", ")})`
      );
      process.exit(1);
    }
  },
};

async function runCli(argv = process.argv.slice(2), env = process.env) {
  const cmd = argv[0] || "";
  const handler = Object.hasOwn(CLI_HANDLERS, cmd) ? CLI_HANDLERS[cmd] : null;
  if (!handler) throw new Error(`Unknown cf-env-secrets command "${cmd}"`);
  await handler(argv, env);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
