import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createIssue } from "./format.mjs";
import { compileGlobs, matchesAnyGlob, toPosix } from "./glob.mjs";
import { checkWranglerConfigs } from "./wrangler.mjs";

const SAFE_ENV_TEMPLATE =
  /(^|\/)(?:\.(?:env|dev\.vars)\.(?:example|template|sample)|[^/]+\.env\.(?:example|template|sample))$/i;

const FORBIDDEN_PATTERNS = [
  { label: "env/secrets file", regex: /(^|\/)\.env($|\.)|\.env$/i },
  { label: "wrangler local secrets file", regex: /(^|\/)\.dev\.vars($|\.)/i },
  { label: "private key or certificate", regex: /\.(pem|key|p12|pfx)$/i },
  { label: "SSH private key", regex: /(^|\/)id_(rsa|ed25519|ecdsa|dsa)$/i },
  { label: "local database file", regex: /\.(sqlite|sqlite3|db|db-wal|db-shm)$/i },
  { label: "service account credential", regex: /(^|\/)service-account[^/]*\.json$/i },
];

function listTrackedFiles(cwd) {
  try {
    const output = execFileSync("git", ["ls-files", "-z"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { files: output.split("\0").filter(Boolean).map(toPosix), error: null };
  } catch (err) {
    const stderr = typeof err?.stderr === "string" ? err.stderr : "";
    const message = err instanceof Error ? err.message : String(err);
    const combined = `${stderr}\n${message}`;
    if (/not a git repository/i.test(combined)) {
      return { files: null, error: null };
    }
    return { files: null, error: combined.trim() || "git ls-files failed" };
  }
}

function checkTrackedForbiddenFiles(cwd, config, issues) {
  const { files: tracked, error } = listTrackedFiles(cwd);
  if (error) {
    issues.push(
      createIssue({
        ruleId: "HYGIENE_GIT_ERROR",
        severity: "error",
        file: ".git",
        line: 1,
        what: `Unable to list git-tracked files (${error.split(/\r?\n/)[0]})`,
        why: "Forbidden-file hygiene checks cannot verify committed secrets when git fails",
        fix: "Ensure git is installed and the repository worktree is healthy, then re-run padgett-check.",
      })
    );
    return 0;
  }
  if (!tracked) return 0;

  const allowGlobs = compileGlobs(config.forbiddenFileAllowlist ?? []);
  for (const rel of tracked) {
    if (SAFE_ENV_TEMPLATE.test(rel)) continue;
    if (matchesAnyGlob(rel, allowGlobs)) continue;

    const match = FORBIDDEN_PATTERNS.find((p) => p.regex.test(rel));
    if (!match) continue;

    issues.push(
      createIssue({
        ruleId: "HYGIENE_FORBIDDEN_FILE",
        severity: "error",
        file: rel,
        line: 1,
        what: `Tracked ${match.label} must not be committed to git`,
        why: "Committing local secrets, keys, or runtime databases leaks credentials into git history",
        fix: `Run 'git rm --cached ${rel}', add it to .gitignore, and rotate any exposed credentials.`,
      })
    );
  }

  return tracked.length;
}

function parseNodeMajor(raw) {
  const match = /^\s*v?(\d+)/.exec(raw);
  return match ? match[1] : null;
}

function expandDockerArgs(line, args) {
  return line.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b) => {
    const key = a || b;
    return args.has(key) ? args.get(key) : m;
  });
}

function checkNodeDockerParity(cwd, config, issues, explicit) {
  const nodeFile = config.nodeVersionFile ?? ".node-version";
  const nodeAbs = path.join(cwd, nodeFile);
  if (!fs.existsSync(nodeAbs)) {
    if (explicit.nodeVersionFile) {
      issues.push(
        createIssue({
          ruleId: "HYGIENE_MISSING_FILE",
          severity: "error",
          file: nodeFile,
          line: 1,
          what: `Configured Node version file "${nodeFile}" does not exist`,
          why: "A missing .node-version file breaks Node/Docker parity verification",
          fix: `Create ${nodeFile} with the target Node major version or update hygiene.nodeVersionFile.`,
        })
      );
    }
    return 0;
  }

  const expectedMajor = parseNodeMajor(fs.readFileSync(nodeAbs, "utf8"));
  if (!expectedMajor) {
    issues.push(
      createIssue({
        ruleId: "HYGIENE_NODE_VERSION_INVALID",
        severity: "error",
        file: nodeFile,
        line: 1,
        what: `Could not parse Node.js major version from ${nodeFile}`,
        why: "CI and Docker parity checks rely on a valid numeric major version in .node-version",
        fix: `Write a single major version (e.g. '24') in ${nodeFile}.`,
      })
    );
    return 1;
  }

  const dockerfiles = config.dockerfiles ?? ["Dockerfile"];
  let checked = 1;

  for (const rel of dockerfiles) {
    const abs = path.join(cwd, rel);
    if (!fs.existsSync(abs)) {
      if (explicit.dockerfiles) {
        issues.push(
          createIssue({
            ruleId: "HYGIENE_MISSING_FILE",
            severity: "error",
            file: rel,
            line: 1,
            what: `Configured Dockerfile "${rel}" does not exist`,
            why: "A missing explicitly configured Dockerfile silently skips Node/Docker parity checks",
            fix: `Create ${rel} or update hygiene.dockerfiles in standards.json.`,
          })
        );
      }
      continue;
    }
    checked += 1;
    const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/);
    const buildArgs = new Map();

    lines.forEach((lineText, idx) => {
      const trimmed = lineText.trim();
      const argMatch = /^ARG\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(trimmed);
      if (argMatch) {
        buildArgs.set(argMatch[1], argMatch[2].trim().replace(/^["']|["']$/g, ""));
        return;
      }
      if (!/^FROM\s+/i.test(trimmed)) return;
      const expanded = expandDockerArgs(trimmed, buildArgs);
      const nodeMatch =
        /(?:^|\s)(?:--platform=\S+\s+)?(?:[a-z0-9._-]+(?::\d+)?\/)*node:v?(\d+)(?:[.\-\w:@]*)?(?=\s|$)/i.exec(
          expanded
        );
      if (!nodeMatch) return;
      const dockerMajor = nodeMatch[1];
      if (dockerMajor !== expectedMajor) {
        issues.push(
          createIssue({
            ruleId: "HYGIENE_NODE_DOCKER_MISMATCH",
            severity: "error",
            file: rel,
            line: idx + 1,
            what: `Dockerfile uses node:${dockerMajor} while ${nodeFile} pins Node ${expectedMajor}`,
            why: "Mismatched Node majors between local/CI and Docker cause subtle runtime drift",
            fix: `Update ${rel}:${idx + 1} to use node:${expectedMajor} (or align ${nodeFile}).`,
          })
        );
      }
    });
  }

  return checked;
}

function hasGitDependency(pkg) {
  const depMaps = [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies];
  return depMaps.some(
    (deps) =>
      deps &&
      typeof deps === "object" &&
      Object.values(deps).some((v) => typeof v === "string" && /^(?:github:|git\+)/.test(v))
  );
}

function checkSinglePackageNpmrc(cwd, dir, issues) {
  const pkgRel = dir === "." ? "package.json" : toPosix(path.join(dir, "package.json"));
  const pkgAbs = path.join(cwd, pkgRel);
  if (!fs.existsSync(pkgAbs)) return 0;

  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgAbs, "utf8"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    issues.push(
      createIssue({
        ruleId: "HYGIENE_INVALID_PACKAGE_JSON",
        severity: "error",
        file: pkgRel,
        line: 1,
        what: `Could not parse ${pkgRel} (${msg})`,
        why: "Invalid package.json breaks dependency and .npmrc hygiene verification",
        fix: `Fix the JSON syntax error in ${pkgRel} and re-run padgett-check.`,
      })
    );
    return 1;
  }

  if (!hasGitDependency(pkg)) return 0;

  const candidates = [
    path.join(cwd, dir === "." ? ".npmrc" : path.join(dir, ".npmrc")),
    path.join(cwd, ".npmrc"),
  ];
  const hasSetting = candidates.some(
    (p) => fs.existsSync(p) && /^\s*allow-git\s*=\s*root\b/m.test(fs.readFileSync(p, "utf8"))
  );
  if (!hasSetting) {
    const npmrcRel = dir === "." ? ".npmrc" : toPosix(path.join(dir, ".npmrc"));
    issues.push(
      createIssue({
        ruleId: "HYGIENE_NPMRC_ALLOW_GIT",
        severity: "error",
        file: npmrcRel,
        line: 1,
        what: `${pkgRel} declares github:/git+ dependencies without 'allow-git=root' in ${npmrcRel}`,
        why: "npm 12+ on Node 24 blocks GitHub-tagged installs unless allow-git=root is configured",
        fix: `Add 'allow-git=root' to ${npmrcRel}.`,
      })
    );
  }
  return 1;
}

function checkNpmrcAllowGit(cwd, config, issues) {
  if (config.requireNpmrcAllowGit === false) return 0;
  const dirs = config.packageDirs?.length > 0 ? config.packageDirs : ["."];
  let checked = 0;
  for (const dir of dirs) {
    checked += checkSinglePackageNpmrc(cwd, dir, issues);
  }
  return checked;
}

function checkThemeInitSync(cwd, config, issues) {
  const syncCfg = config.themeInitSync;
  if (!syncCfg) return 0;

  const targetRel = typeof syncCfg === "string" ? syncCfg : syncCfg.target;
  const sourceRel =
    typeof syncCfg === "string"
      ? "node_modules/@apadgett/design/src/theme-init.js"
      : (syncCfg.source ?? "node_modules/@apadgett/design/src/theme-init.js");

  const targetAbs = path.join(cwd, targetRel);
  const sourceAbs = path.join(cwd, sourceRel);

  if (!fs.existsSync(targetAbs)) {
    issues.push(
      createIssue({
        ruleId: "HYGIENE_THEME_INIT_SYNC",
        severity: "error",
        file: targetRel,
        line: 1,
        what: `Configured theme-init script "${targetRel}" does not exist`,
        why: "Strict-CSP sites must serve a local theme-init.js byte-synced with @apadgett/design",
        fix: `Copy ${sourceRel} to ${targetRel}.`,
      })
    );
    return 1;
  }

  if (!fs.existsSync(sourceAbs)) {
    issues.push(
      createIssue({
        ruleId: "HYGIENE_THEME_INIT_SOURCE_MISSING",
        severity: "error",
        file: sourceRel,
        line: 1,
        what: `Configured theme-init source "${sourceRel}" does not exist`,
        why: "A missing theme-init source turns strict-CSP parity verification into a silent no-op",
        fix: `Run 'npm ci' to restore ${sourceRel}, or update hygiene.themeInitSync.source in standards.json.`,
      })
    );
    return 1;
  }

  const targetBuf = fs.readFileSync(targetAbs);
  const sourceBuf = fs.readFileSync(sourceAbs);
  if (Buffer.compare(targetBuf, sourceBuf) !== 0) {
    issues.push(
      createIssue({
        ruleId: "HYGIENE_THEME_INIT_SYNC",
        severity: "error",
        file: targetRel,
        line: 1,
        what: `${targetRel} has drifted from ${sourceRel}`,
        why: "Out-of-sync theme-init.js copies miss FOUC, dark-mode, and iOS PWA fixes from @apadgett/design",
        fix: `Run 'cp ${sourceRel} ${targetRel}' to restore exact byte parity.`,
      })
    );
  }
  return 1;
}

export function checkHygiene(cwd, config, { explicit = {} } = {}) {
  const issues = [];
  const trackedCount = checkTrackedForbiddenFiles(cwd, config, issues);
  const nodeCount = checkNodeDockerParity(cwd, config, issues, explicit);
  const wranglerCount = checkWranglerConfigs(cwd, config, issues, {
    explicitWranglerFiles: Boolean(explicit.wranglerFiles),
  });
  const npmrcCount = checkNpmrcAllowGit(cwd, config, issues);
  const themeCount = checkThemeInitSync(cwd, config, issues);

  return {
    name: "hygiene",
    checkedCount: trackedCount + nodeCount + wranglerCount + npmrcCount + themeCount,
    issues,
  };
}
