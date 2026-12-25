# Shared Workflows & Engineering Standards (`padgett-andrew/workflows` / `@apadgett/standards`)

Public, zero-dependency engineering standards package and reusable GitHub Actions workflow library:
1. **Reusable GitHub Actions workflows & composite actions (`@v2`)** for Cloudflare Workers, Go, Docker/GHCR, Python (`uv`), ops/Compose verification, browser/accessibility auditing, AI evals, and opt-in headless agents.
2. **Installable dev-tooling package (`@apadgett/standards`)** shipping shared Biome 2.6, SolidJS TypeScript, SolidJS 2.0 ESLint, `dependency-cruiser`, `gitleaks`, and Renovate presets plus the zero-dependency `padgett-check` fitness CLI.

This repository is strictly public and generic — containing zero private repository metadata, private endpoints, or cross-repo secrets — so any repository can call `@v2` workflows and install `@apadgett/standards` via GitHub tags without npm registry tokens.

## Architecture

```mermaid
flowchart LR
  subgraph Public["padgett-andrew/workflows (Public Library)"]
    direction TB
    PKG["@apadgett/standards (v2.6.0)<br/>Biome 2.6 · ESLint Solid · Depcruise · TS · Renovate"]
    CLI["padgett-check CLI<br/>sizes · hygiene · docs · migrations · workflows · compose-dr"]
    WFS["Reusable Workflows (@v2)<br/>cf-verify · cf-preview · cf-deploy · browser-verify<br/>go-verify · python-verify · docker-publish · ops-verify<br/>health-monitor · ai-eval · agent-solve · agent-router"]
    ACT["Composite Actions & Scripts<br/>cf-deploy-core · cf-preview-core · browser-verify-core<br/>go-verify-core · agent-solve-core · gitleaks/actionlint-scan"]
    WFS --> ACT
  end

  subgraph Consumers["Consumer Repositories (Public & Private)"]
    LOCAL["Local Dev / Pre-commit<br/>npm run verify + templates/pre-commit"]
    CI["Caller CI/CD Workflows<br/>uses: padgett-andrew/workflows/.github/workflows/*@v2"]
  end

  subgraph Targets["Runtime & Quality Targets"]
    CF["Cloudflare Workers<br/>Preview Aliases + Atomic Deploy/Rollback"]
    AUDIT["Live Browser Audit<br/>Headers + Playwright + axe-core WCAG 2.1 AA"]
    GHCR["GHCR Container Registry<br/>Multi-Arch Images + Provenance"]
  end

  PKG --> LOCAL
  CLI --> LOCAL
  CLI --> CI
  WFS --> CI
  ACT --> CF
  ACT --> AUDIT
  WFS --> GHCR
```

## Installing `@apadgett/standards`

Ensure `.npmrc` includes `allow-git=root` (required by npm 12+ on Node 24 for GitHub-tagged packages), then add:

```json
{
  "devDependencies": {
    "@apadgett/standards": "github:padgett-andrew/workflows#v2.6.0"
  }
}
```

### Extending Shared Presets
- **Biome 2.6 (`biome.json`):**
  - Canonical manifest: `"extends": ["@apadgett/standards/configs/base"]` (add `"@apadgett/standards/configs/worker"` for Cloudflare Workers runtime `noNodejsModules` enforcement)
  - Direct subpath (legacy compat): `"extends": ["@apadgett/standards/biome"]`
- **TypeScript (`tsconfig.json`):** `"extends": "@apadgett/standards/tsconfig/solid"`
- **SolidJS 2.0 ESLint (`eslint.config.mjs`):** `import { createSolidEslintConfig } from "@apadgett/standards/eslint-solid"; export default createSolidEslintConfig();`
- **Dependency Cruiser (`.dependency-cruiser.cjs`):** `const { createDepcruiseConfig } = require("@apadgett/standards/depcruise");` (supports `unresolvableAllowlist` and `orphanExclusions`)
- **Renovate (`renovate.json`):** `"extends": ["github>padgett-andrew/workflows//configs/renovate.json"]`
- **Secret scanning (`gitleaks`):** `configs/gitleaks.toml`

## Fitness CLI (`npx padgett-check`)

Zero-dependency ESM CLI driven by an optional repo-root `standards.json` (schema-validated on load):

```bash
npx padgett-check --all           # Run sizes, hygiene, docs, migrations, workflows, and opt-in compose-dr checks
npx padgett-check --sizes         # Logical-line budgets (400 warn / 750 cap; 600/1000 .rs, #[cfg(test)] excluded), append-growth guard, permanent & ratchet allowlists
npx padgett-check --hygiene       # Forbidden tracked files, Node/Docker parity, Wrangler, .npmrc, fail-loud theme-init sync
npx padgett-check --docs          # Verify backticked paths, relative links, shell-fence scripts, and Make targets
npx padgett-check --migrations    # Expand-and-contract SQL guard (SQL lexer with PostgreSQL $$ blocks + Drizzle + Goose)
npx padgett-check --workflows     # SHA + # vX.Y.Z pins, least-privilege permissions (rejects write-all), timeouts, injection (including github.head_ref), dep-bot checks
npx padgett-check --compose-dr    # Opt-in Docker Compose Postgres/PostGIS/pgvector backup, restore, and data-mount exclusion parity
npx padgett-check --all --verbose # Print every warning line without collapsing repetitive per-rule warnings
npx padgett-check --all --strict  # Treat warnings as non-zero failures (always prints all warnings)
```

To enable `--compose-dr` during `--all` in Docker Compose infrastructure repositories, add a `composeDr` block to `standards.json` (disabled by default when omitted so non-Compose repositories see zero noise):

```json
{
  "composeDr": {
    "composeGlobs": ["stacks/*/compose.{yaml,yml}"],
    "backupScript": "scripts/backup.sh",
    "restoreScript": "scripts/restore.sh",
    "excludesFile": "scripts/restic-excludes.txt"
  }
}
```

Every diagnostic prints self-remediating output:
`[RULE_ID] path:line — What violated -> Why it matters -> Exact fix`

In standard summary output, repetitive warnings for the same rule collapse cleanly after the first 5 occurrences (`... and N more [RULE_ID] warning(s)`); errors and `--strict` / `--verbose` / `--json` output are always exhaustive.

## Reusable Workflows & Actions (`@v2`)

| Workflow / Action | Purpose |
| :--- | :--- |
| `.github/workflows/cf-verify.yml@v2` | Case-insensitive forbidden-file guard, SHA256-verified `gitleaks`, Node setup, unified `verify-command` (or granular lint/typecheck/sizes/build/test/dry-run). |
| `.github/workflows/cf-preview.yml@v2` | Uploads PR previews (`pr-<N>`), exports `outputs.preview-url`, and maintains a sticky PR comment via shared `cf-preview-core`. |
| `.github/workflows/cf-deploy.yml@v2` | Credential check, optional `pre-deploy-command`, scoped build secrets, optional `DOPPLER_TOKEN` secret fetching with JSONC/TOML `[vars]` exclusion, atomic `wrangler deploy --secrets-file`, smoke check + auto-rollback via `cf-deploy-core`. |
| `.github/workflows/browser-verify.yml@v2` | Verifies live/preview URLs via HTTP security header & HTML sanity checks plus cached, version-pinned Playwright + `@axe-core/playwright` desktop (`1280x800`) & mobile (`390x844`) WCAG 2.1 AA audits, optional multi-theme screenshots, or custom `playwright-command`. |
| `.github/workflows/go-verify.yml@v2` | `gitleaks`, Go setup, pinned `golangci-lint`, OpenAPI drift, size check, `-race` tests, optional digest-pinned PostgreSQL 17 service container via `go-verify-core`. |
| `.github/workflows/docker-publish.yml@v2` | Multi-arch (`linux/amd64,linux/arm64`) GHCR build & push (`sha-<short>`, optional `latest`/semver), scoped GHA cache, and provenance attestation on public repos. |
| `.github/workflows/python-verify.yml@v2` | `gitleaks`, `setup-uv` with scoped lockfile cache, `ruff check`, `ruff format --check`, optional `import-linter`, size check, `pytest`. |
| `.github/workflows/ops-verify.yml@v2` | `gitleaks`, pinned `actionlint-scan`, `shellcheck`, optional SHA256-verified `shfmt`, Docker Compose `config -q` validation, custom DR/parity check. |
| `.github/workflows/health-monitor.yml@v2` | Single-endpoint HTTP 200 + JSON field assertion with retries, temp-file response handling, and optional `ALERT_WEBHOOK_URL` / `ALERT_WEBHOOK_TOKEN` push alerting on failure. |
| `.github/workflows/ai-eval.yml@v2` | Unified AI evaluation workflow supporting `offline` PR checks and `live-canary` runs across `node`, `go`, and `python` with graceful secret-skip notices, `$GITHUB_STEP_SUMMARY`, and sticky regression issue lifecycle. |
| `.github/workflows/agent-solve.yml@v2` | Opt-in provider-agnostic headless coding agent runner (`claude` / `codex` / `gemini` pinned to exact CLI versions via `agent-solve-core`) with actor allowlist, `Out of scope` forbidden-path enforcement, bounded verify-and-repair retries, PR creation, and zero-trust low-risk auto-merge. |
| `.github/workflows/agent-router.yml@v2` | Opt-in intent router for `/solve` and `/spec` issue comments and owner-gated auto-triage, enforcing read-only CLI flags and post-run clean-worktree verification before dispatching `agent-solve.yml`. |
| `.github/actions/actionlint-scan@v2` | Composite action running SHA256-verified `actionlint` (`amd64` + `arm64`). |
| `.github/actions/agent-solve-core@v2` | Composite action powering `agent-solve.yml` (`scripts/agent-prompt-builder.mjs`, `scripts/agent-providers.mjs`, `scripts/run-headless-agent.mjs`). |
| `.github/actions/browser-verify-core@v2` | Composite action powering `browser-verify.yml` (`scripts/check-live-headers.mjs`, `scripts/run-browser-audit.mjs`, `scripts/browser-audit-screenshots.mjs`) with pinned Playwright & Chromium cache. |
| `.github/actions/cf-deploy-core@v2` | Composite action powering `cf-deploy.yml` via zero-dependency `scripts/cf-env-secrets.mjs`. |
| `.github/actions/cf-preview-core@v2` | Composite action powering `cf-preview.yml` via `scripts/cf-env-secrets.mjs` with `preview-url` output and safe sticky PR comments. |
| `.github/actions/gitleaks-scan@v2` | SHA256-verified `gitleaks` working-tree scan (`x64` + `arm64`) using repo config or `configs/gitleaks.toml`. |
| `.github/actions/go-verify-core@v2` | Composite action powering `go-verify.yml` (checkout, `gitleaks`, Go setup, `golangci-lint`, OpenAPI drift, sizes, tests, build). |

## Templates & Shared Agent Skills
- `templates/AGENTS.md` (`<= 55L` skeleton, including the always-on **End-User Value Test** copy-restraint invariant)
- `templates/ARCHITECTURE.md` (`<= 70L` skeleton)
- `templates/adr-template.md`
- `templates/pre-commit` (`<1s` staged forbidden-file + `gitleaks git --staged` hook)
- `templates/github/` (`ISSUE_TEMPLATE/agent_task.md`, `ISSUE_TEMPLATE/product_spec.md`, `PULL_REQUEST_TEMPLATE.md`)
- `skills/spec-to-slice/SKILL.md` (5-step PM workflow for grounded acceptance criteria, conflict-free vertical slicing, and agent-ready GitHub issues)

Repositories installing `@apadgett/standards` (and optionally `@apadgett/design`) can expose bundled skills via `.agents/skills.json`:

```json
{
  "entries": [
    { "path": "node_modules/@apadgett/standards/skills" },
    { "path": "node_modules/@apadgett/design/skills" }
  ]
}
```

## Tagging Releases

1. Bump `package.json#version`, `AGENTS.md`, `ARCHITECTURE.md`, and `README.md`.
2. Run `npm run verify` and merge the release PR with green CI on `main`.
3. Tag, move floating `v2`, and publish a GitHub Release:

```bash
git tag -a v2.6.0 -m "v2.6.0"
git tag -fa v2 -m "v2 — v2.6.0"
git push origin main v2.6.0
git push --force origin refs/tags/v2
gh release create v2.6.0 --title "v2.6.0" --generate-notes
```
