import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const REPO_ROOT = path.resolve(".");
const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github/workflows");
const ACTIONS_DIR = path.join(REPO_ROOT, ".github/actions");

function listYamlFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...listYamlFiles(full));
    else if (/\.ya?ml$/.test(entry.name)) results.push(full);
  }
  return results.sort();
}

describe("GitHub Actions workflows & composite actions invariants", () => {
  const workflowFiles = listYamlFiles(WORKFLOWS_DIR);
  const actionFiles = listYamlFiles(ACTIONS_DIR);
  const allYaml = [...workflowFiles, ...actionFiles];

  it("includes every expected v2 reusable workflow and composite action", () => {
    const wfNames = workflowFiles.map((f) => path.basename(f));
    for (const expected of [
      "cf-deploy.yml",
      "cf-preview.yml",
      "cf-verify.yml",
      "ci.yml",
      "docker-publish.yml",
      "go-verify.yml",
      "health-monitor.yml",
      "ops-verify.yml",
      "portfolio-audit.yml",
      "portfolio-health.yml",
      "python-verify.yml",
    ]) {
      assert.ok(wfNames.includes(expected), `Missing workflow ${expected}`);
    }

    const actionNames = actionFiles.map((f) => path.basename(path.dirname(f)));
    for (const expected of ["cf-preview-core", "check-sizes", "gitleaks-scan", "go-verify-core"]) {
      assert.ok(actionNames.includes(expected), `Missing composite action ${expected}`);
    }
  });

  it("pins every third-party uses: action to a 40-char commit SHA", () => {
    const usesRegex = /^\s*(?:-\s+)?uses:\s*([^\s#]+)/;
    for (const file of allYaml) {
      const rel = path.relative(REPO_ROOT, file);
      const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        assert.equal(line.includes("\t"), false, `${rel}:${idx + 1} must not contain hard tabs`);
        const m = usesRegex.exec(line);
        if (!m) return;
        const ref = m[1];
        if (ref.startsWith("./")) return;
        if (ref.startsWith("padgett-andrew/workflows/")) {
          assert.match(ref, /@v2$/, `${rel}:${idx + 1} internal ref must target @v2`);
          return;
        }
        assert.match(
          ref,
          /@[0-9a-f]{40}$/,
          `${rel}:${idx + 1} third-party action "${ref}" must pin a 40-char commit SHA`
        );
      });
    }
  });

  it("never references secrets.* inside if: conditions or uses Date.now() GITHUB_ENV delimiters", () => {
    for (const file of allYaml) {
      const rel = path.relative(REPO_ROOT, file);
      const text = fs.readFileSync(file, "utf8");
      assert.equal(
        /^\s*if:.*\bsecrets\./m.test(text),
        false,
        `${rel} must not reference secrets.* inside an if: expression`
      );
      assert.equal(
        text.includes("Date.now()"),
        false,
        `${rel} must use crypto.randomBytes instead of Date.now() for GITHUB_ENV delimiters`
      );
    }
  });

  it("keeps cf-preview.yml DRY via cf-preview-core and check-sizes delegating to padgett-check", () => {
    const preview = fs.readFileSync(path.join(WORKFLOWS_DIR, "cf-preview.yml"), "utf8");
    assert.ok(preview.includes("padgett-andrew/workflows/.github/actions/cf-preview-core@v2"));
    assert.equal(
      preview.includes("npx --no-install wrangler"),
      false,
      "cf-preview.yml should delegate upload to core"
    );
    assert.ok(
      preview.split(/\r?\n/).length < 150,
      "cf-preview.yml should stay concise via cf-preview-core"
    );

    const checkSizes = fs.readFileSync(path.join(ACTIONS_DIR, "check-sizes/action.yml"), "utf8");
    assert.ok(checkSizes.includes("bin/padgett-check.mjs"));
  });

  it("uses multiline masking, atomic --secrets-file, and env unset in cf-deploy.yml", () => {
    const deploy = fs.readFileSync(path.join(WORKFLOWS_DIR, "cf-deploy.yml"), "utf8");
    assert.ok(deploy.includes('crypto.randomBytes(16).toString("hex")'));
    assert.ok(deploy.includes("str.split(/\\r?\\n/)"));
    assert.ok(deploy.includes("--secrets-file"));
    assert.ok(deploy.includes("pre-deploy-command"));
    assert.ok(deploy.includes("DEPLOY_SECRETS_JSON"));
    assert.ok(deploy.includes("unset DEPLOY_SECRETS_JSON"));
    assert.ok(deploy.includes("trap cleanup EXIT"));
  });

  it("sets up QEMU before multi-arch Docker Buildx in docker-publish.yml", () => {
    const dockerPub = fs.readFileSync(path.join(WORKFLOWS_DIR, "docker-publish.yml"), "utf8");
    const qemuIdx = dockerPub.indexOf("docker/setup-qemu-action@");
    const buildxIdx = dockerPub.indexOf("docker/setup-buildx-action@");
    assert.ok(qemuIdx > 0, "docker-publish.yml must configure docker/setup-qemu-action");
    assert.ok(qemuIdx < buildxIdx, "setup-qemu-action must run before setup-buildx-action");
  });
});
