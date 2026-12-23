# Shared Workflows & Engineering Standards (`padgett-andrew/workflows` / `@apadgett/standards`)

Dual-use control plane powering my portfolio:
1. **Reusable GitHub Actions workflows & composite actions (`@v2`)** across Cloudflare Workers, Go, Docker/GHCR, Python (`uv`), and homelab/ops repositories.
2. **Installable dev-tooling package (`@apadgett/standards`)** shipping shared Biome 2.6, TypeScript, SolidJS 2.0 ESLint, `dependency-cruiser`, Ruff, `golangci-lint`, `gitleaks`, and Renovate presets plus the zero-dependency `padgett-check` fitness CLI.

This repository is public so private repositories under `padgett-andrew` can invoke workflows and install `@apadgett/standards` via GitHub tags on GitHub Free without storing npm tokens or secrets.

## Installing `@apadgett/standards`

Ensure `.npmrc` includes `allow-git=root` (required by npm 12+ on Node 24 for GitHub-tagged packages), then add:

```json
{
  "devDependencies": {
    "@apadgett/standards": "github:padgett-andrew/workflows#v2.4.0"
  }
}
```

### Extending Shared Presets
- **Biome 2.6 (`biome.json`):**
  - Canonical manifest: `"extends": ["@apadgett/standards/configs/base"]` (add `"@apadgett/standards/configs/worker"` for Cloudflare Workers runtime `noNodejsModules` enforcement)
  - Direct subpath (legacy compat): `"extends": ["@apadgett/standards/biome"]`
- **TypeScript (`tsconfig.json`):** `"extends": "@apadgett/standards/tsconfig/solid"` (or `base` / `astro`)
- **SolidJS 2.0 ESLint (`eslint.config.mjs`):** `import { createSolidEslintConfig } from "@apadgett/standards/eslint-solid"; export default createSolidEslintConfig();`
- **Dependency Cruiser (`.dependency-cruiser.cjs`):** `const { createDepcruiseConfig } = require("@apadgett/standards/depcruise");` (supports `unresolvableAllowlist` and `orphanExclusions`)
- **Renovate (`renovate.json`):** `"extends": ["github>padgett-andrew/workflows//configs/renovate.json"]`
- **Python / Go / Rust / Secrets reference configs:** `configs/ruff.base.toml`, `configs/golangci.base.yml`, `configs/clippy.base.toml`, `configs/gitleaks.toml`

## Fitness CLI (`npx padgett-check`)

Zero-dependency ESM CLI driven by an optional repo-root `standards.json` (schema-validated on load):

```bash
npx padgett-check --all          # Run sizes, hygiene, docs, migrations, and workflows checks
npx padgett-check --sizes        # Logical-line budgets (400 warn / 750 cap; 600/1000 .rs, #[cfg(test)] excluded), append-growth guard, permanent & ratchet allowlists
npx padgett-check --hygiene      # Forbidden tracked files, Node/Docker parity, Wrangler, .npmrc, theme-init sync
npx padgett-check --docs         # Verify backticked paths, relative links, shell-fence scripts, and Make targets
npx padgett-check --migrations   # Expand-and-contract SQL guard (SQL lexer + Drizzle folders + Goose Up-section)
npx padgett-check --workflows    # SHA + # vX.Y.Z pins, permissions, timeouts, injection, and dep-bot checks
npx padgett-check --all --strict # Treat warnings as non-zero failures
```

Every failure prints self-remediating output:
`[RULE_ID] path:line — What violated -> Why it matters -> Exact fix`

## Reusable Workflows & Actions (`@v2`)

| Workflow / Action | Purpose |
| :--- | :--- |
| `.github/workflows/cf-verify.yml@v2` | Case-insensitive forbidden-file guard, SHA256-verified `gitleaks`, Node setup, unified `verify-command` (or granular lint/typecheck/sizes/build/test/dry-run). |
| `.github/workflows/cf-preview.yml@v2` | Uploads PR previews (`pr-<N>`), exports `outputs.preview-url`, and maintains a sticky PR comment via shared `cf-preview-core`. |
| `.github/workflows/browser-verify.yml@v2` | Verifies live/preview URLs via HTTP security header & HTML sanity checks plus desktop (`1280x800`) & mobile (`390x844`) Playwright + `@axe-core/playwright` WCAG 2.1 AA audits, optional multi-theme full-page screenshots (`capture-screenshots`, `screenshot-themes`, `artifact-name`), or custom `playwright-command`. |
| `.github/workflows/cf-deploy.yml@v2` | Credential check, optional `pre-deploy-command`, scoped build secrets, optional `DOPPLER_TOKEN` secret fetching, `sync-secrets`/`wrangler-config`, atomic `wrangler deploy --secrets-file`, smoke check + auto-rollback. |
| `.github/workflows/go-verify.yml@v2` | `gitleaks`, Go setup, pinned `golangci-lint`, OpenAPI drift, size check, `-race` tests, optional digest-pinned PostgreSQL 17 service container via `go-verify-core`. |
| `.github/workflows/docker-publish.yml@v2` | Multi-arch (`linux/amd64,linux/arm64`) GHCR build & push (`sha-<short>`, optional `latest`/semver), scoped GHA cache, and provenance attestation on public repos. |
| `.github/workflows/python-verify.yml@v2` | `gitleaks`, `setup-uv` with scoped lockfile cache, `ruff check`, `ruff format --check`, optional `import-linter`, size check, `pytest`. |
| `.github/workflows/ops-verify.yml@v2` | `gitleaks`, pinned `actionlint-scan`, `shellcheck`, optional SHA256-verified `shfmt`, Docker Compose `config -q` validation, custom DR/parity check. |
| `.github/workflows/health-monitor.yml@v2` | Single-endpoint HTTP 200 + JSON field assertion with retries, temp-file response handling, and optional `ALERT_WEBHOOK_URL` / `ALERT_WEBHOOK_TOKEN` push alerting on failure. |
| `.github/workflows/agent-solve.yml@v2` | Provider-agnostic headless agent runner (`claude` / `codex` / `gemini` via `agent-solve-core`) with actor allowlist, `Out of scope` forbidden-path enforcement, bounded verify-and-repair retries, PR creation, and zero-trust low-risk auto-merge. |
| `.github/workflows/project-sync.yml@v2` | Syncs issue and PR lifecycle transitions to canonical GitHub Projects v2 columns (`Inbox`, `Spec`, `Ready for Agent`, `In Progress`, `In Review`, `Done`) via `scripts/sync-project-status.mjs`. |
| `.github/workflows/ai-eval.yml@v2` | Unified AI evaluation workflow supporting `offline` PR checks and `live-canary` runs across `node`, `go`, and `python` with graceful secret-skip notices, `$GITHUB_STEP_SUMMARY`, and sticky regression issue lifecycle. |
| `.github/workflows/portfolio-health.yml` | Daily scheduled matrix dynamically generated from `configs/portfolio.json` with optional webhook failure alerting. |
| `.github/workflows/portfolio-audit.yml` | Weekly cross-repo drift audit across the 10 active repos in `configs/portfolio.json` (`@apadgett/standards`, `@apadgett/design`, `@apadgett/decision-engine`, Node) with auto-closing sticky issue. |
| `.github/workflows/portfolio-propagate.yml` | Hybrid deterministic-first + agent-fallback fleet PR propagator (`scripts/portfolio-propagate.mjs`) that bumps drifted repos from `configs/portfolio.json`. |
| `.github/actions/actionlint-scan@v2` | Composite action running SHA256-verified `actionlint` (`amd64` + `arm64`). |
| `.github/actions/agent-solve-core@v2` | Composite action powering `agent-solve.yml` (`scripts/agent-prompt-builder.mjs` + `scripts/run-headless-agent.mjs`). |
| `.github/actions/browser-verify-core@v2` | Composite action powering `browser-verify.yml` (`scripts/check-live-headers.mjs` + `scripts/run-browser-audit.mjs` + `scripts/browser-audit-screenshots.mjs`). |
| `.github/actions/cf-preview-core@v2` | Composite action powering `cf-preview.yml` with scoped build secrets, `preview-url` output, and safe sticky PR comments. |
| `.github/actions/check-sizes@v2` | Composite action delegating to `bin/padgett-check.mjs --sizes`. |
| `.github/actions/gitleaks-scan@v2` | SHA256-verified `gitleaks` working-tree scan (`x64` + `arm64`) using repo config or `configs/gitleaks.toml`. |
| `.github/actions/go-verify-core@v2` | Composite action powering `go-verify.yml` (checkout, `gitleaks`, Go setup, `golangci-lint`, OpenAPI drift, sizes, tests, build). |

## Templates, Scripts & Shared Agent Skills
- `templates/AGENTS.md` (`<= 55L` skeleton, including the always-on **End-User Value Test** copy-restraint invariant)
- `templates/ARCHITECTURE.md` (`<= 70L` skeleton)
- `templates/adr-template.md`
- `templates/pre-commit` (`<1s` staged forbidden-file + `gitleaks git --staged` hook)
- `templates/github/` (`ISSUE_TEMPLATE/agent_task.md`, `ISSUE_TEMPLATE/product_spec.md`, `PULL_REQUEST_TEMPLATE.md`)
- `skills/spec-to-slice/SKILL.md` (5-step portfolio PM workflow for grounded acceptance criteria, conflict-free vertical slicing, and agent-ready GitHub issues)
- `scripts/bootstrap-project.mjs` (idempotent cross-repo label + GitHub Projects v2 column bootstrapper)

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

1. Bump `package.json#version`, `configs/portfolio.json#expectedStandardsTag`, `AGENTS.md`, `ARCHITECTURE.md`, and `README.md`.
2. Run `npm run verify` and merge the release PR with green CI on `main`.
3. Tag, move floating `v2`, and publish a GitHub Release:

```bash
git tag -a v2.4.0 -m "v2.4.0"
git tag -fa v2 -m "v2 — v2.4.0"
git push origin main v2.4.0
git push --force origin refs/tags/v2
gh release create v2.4.0 --title "v2.4.0" --generate-notes
```
