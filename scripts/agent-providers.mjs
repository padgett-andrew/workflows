import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeLabelNames } from "./agent-prompt-builder.mjs";

export const PROVIDER_PRIORITY = Object.freeze(["claude", "codex", "gemini"]);
export const PINNED_PROVIDER_VERSIONS = Object.freeze({
  claude: "2.1.358",
  codex: "0.180.0",
  gemini: "0.74.1",
});

const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const specOf = (name, npmPackage, version, binary, apiKeyEnv) =>
  Object.freeze({
    name,
    npmPackage,
    version,
    packageSpec: `${npmPackage}@${version}`,
    binary,
    apiKeyEnv,
    label: `agent:${name}`,
  });

export const PROVIDER_SPECS = Object.freeze({
  claude: specOf(
    "claude",
    "@anthropic-ai/claude-code",
    PINNED_PROVIDER_VERSIONS.claude,
    "claude",
    "ANTHROPIC_API_KEY"
  ),
  codex: specOf(
    "codex",
    "@openai/codex",
    PINNED_PROVIDER_VERSIONS.codex,
    "codex",
    "OPENAI_API_KEY"
  ),
  gemini: specOf(
    "gemini",
    "@google/gemini-cli",
    PINNED_PROVIDER_VERSIONS.gemini,
    "gemini",
    "GEMINI_API_KEY"
  ),
});

const hasEnv = (env, key) => Boolean(String(env?.[key] ?? "").trim());

export function defaultRunCommand(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 20 * 1024 * 1024,
    ...options,
  });
}

export function resolveProvider({
  requestedProvider = "auto",
  issueLabels = [],
  env = process.env,
} = {}) {
  const labels = normalizeLabelNames(issueLabels);
  for (const name of PROVIDER_PRIORITY) {
    const spec = PROVIDER_SPECS[name];
    if (!labels.includes(spec.label)) continue;
    if (!hasEnv(env, spec.apiKeyEnv)) {
      throw new Error(`Label "${spec.label}" selected "${name}", but ${spec.apiKeyEnv} is unset`);
    }
    return name;
  }

  const req = String(requestedProvider ?? "auto")
    .trim()
    .toLowerCase();
  if (req && req !== "auto") {
    const spec = PROVIDER_SPECS[req];
    if (!spec) throw new Error(`Unsupported agent provider "${requestedProvider}".`);
    if (!hasEnv(env, spec.apiKeyEnv)) {
      throw new Error(`Provider "${spec.name}" requires ${spec.apiKeyEnv} to be set`);
    }
    return spec.name;
  }

  for (const name of PROVIDER_PRIORITY) {
    if (hasEnv(env, PROVIDER_SPECS[name].apiKeyEnv)) return name;
  }
  throw new Error(
    "No agent provider API key configured (ANTHROPIC_API_KEY, OPENAI_API_KEY, or GEMINI_API_KEY)"
  );
}

export function buildProviderCommand(
  provider,
  { prompt, model = "", maxTurns = 25, toolsBinDir = "", readOnly = false } = {}
) {
  const spec = PROVIDER_SPECS[provider];
  if (!spec) throw new Error(`Unsupported agent provider "${provider}"`);
  const command = toolsBinDir ? path.join(toolsBinDir, spec.binary) : spec.binary;
  const m = String(model ?? "").trim();
  const modelArgs = m ? ["--model", m] : [];
  const p = String(prompt ?? "");
  let args;
  if (provider === "claude") {
    const permFlags = readOnly
      ? ["--permission-mode", "plan", "--allowedTools", "Read,Glob,Grep"]
      : ["--permission-mode", "acceptEdits"];
    args = [
      "-p",
      p,
      "--output-format",
      "json",
      "--max-turns",
      String(maxTurns),
      ...permFlags,
      ...modelArgs,
    ];
  } else if (provider === "codex") {
    const modeFlags = readOnly ? ["--sandbox", "read-only"] : ["--full-auto"];
    args = ["exec", ...modeFlags, ...modelArgs, p];
  } else {
    const modeFlags = readOnly ? ["--approval-mode", "plan"] : ["--yolo", "--skip-trust"];
    args = ["-p", p, ...modeFlags, "--output-format", "json", ...modelArgs];
  }
  return { command, args, ...spec };
}

export function ensureProviderInstalled(provider, opts = {}) {
  const { toolsDir, env = process.env, runCommand = defaultRunCommand } = opts;
  const spec = PROVIDER_SPECS[provider];
  if (!spec) throw new Error(`Unsupported agent provider "${provider}"`);
  if (!EXACT_SEMVER_RE.test(spec.version)) {
    throw new Error(`Provider "${provider}" version "${spec.version}" must be an exact semver pin`);
  }
  const baseDir = path.resolve(
    toolsDir || path.join(env.RUNNER_TEMP || os.tmpdir(), "agent-tools")
  );
  const binDir = path.join(baseDir, "node_modules", ".bin");
  const binPath = path.join(binDir, spec.binary);
  fs.mkdirSync(baseDir, { recursive: true });
  const pkgPath = path.join(baseDir, "package.json");
  if (!fs.existsSync(pkgPath)) fs.writeFileSync(pkgPath, '{"private":true}\n', "utf8");
  if (!fs.existsSync(binPath)) {
    const args = [
      "--prefix",
      baseDir,
      "install",
      "--no-audit",
      "--no-fund",
      "--save-exact",
      spec.packageSpec,
    ];
    try {
      runCommand("npm", args, { cwd: baseDir, env });
    } catch (err) {
      const detail =
        [err?.stderr, err?.stdout].filter((s) => typeof s === "string" && s.trim()).join("\n") ||
        (err instanceof Error ? err.message : String(err));
      throw new Error(`Failed to install pinned agent CLI ${spec.packageSpec}: ${detail.trim()}`);
    }
    if (!fs.existsSync(binPath)) {
      throw new Error(
        `Installed ${spec.packageSpec}, but expected binary "${spec.binary}" was not found in ${binDir}`
      );
    }
  }
  return binDir;
}
