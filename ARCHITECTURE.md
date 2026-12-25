# Architecture (`ARCHITECTURE.md`)

## 1. Public Standards & Workflow Library
`padgett-andrew/workflows` ships two public, generic surfaces in lockstep without storing private fleet metadata or cross-repo secrets:
1. **GitHub Actions Reusable Workflows & Composite Actions (`@v2`):** CI verification, PR previews, screenshot-backed browser audits, atomic Cloudflare deploy/rollback, Go/Python/Docker/ops verification, single-endpoint health checks, AI evals, and opt-in headless agent execution under `.github/workflows/` and `.github/actions/`.
2. **Installable Standards Package (`@apadgett/standards`):** Shared Biome 2.6, SolidJS TypeScript, SolidJS 2.0 ESLint, `dependency-cruiser`, `gitleaks`, and Renovate presets, bundled PM skills (`skills/`), and the `padgett-check` CLI installed via `github:padgett-andrew/workflows#v2.6.0` (with `.npmrc` `allow-git=root`).

## 2. Package Layout & Boundaries

| Path | Responsibility | Constraints |
| :--- | :--- | :--- |
| `biome-manifest.json` | Biome `>=2.6` config manifest exposed via `exports["."].biome` | Must stay compatible with `exports["./biome"]` |
| `configs/` | Shared presets (`biome.base.json`, `biome-worker.json`, `tsconfig.solid.json`, `eslint-solid.config.mjs`, `depcruise.base.cjs`, `gitleaks.toml`, `renovate.json`) | Pure declarative configs or zero-dep factories |
| `bin/padgett-check.mjs` | Thin CLI argument parser and exit-code/annotation/summary adapter | No check logic; delegates to `src/check/` |
| `src/check/` | Modular fitness checkers (`sizes`, `size-metrics`, `size-growth`, `hygiene`, `wrangler`, `docs`, `migrations`, `workflows`, `compose-dr`, `compose-parse`, `config`, `config-validate`, `format`, `glob`) | Node built-ins only; `<= 350` logical lines target / `<= 400` ceiling |
| `.github/actions/` | Reusable composite actions (`actionlint-scan`, `agent-solve-core`, `browser-verify-core`, `cf-deploy-core`, `cf-preview-core`, `gitleaks-scan`, `go-verify-core`) | SHA-pinned actions; SHA256-verified binaries (amd64 + arm64) |
| `.github/workflows/` | Reusable stack & delivery workflows (`cf-verify`, `cf-preview`, `cf-deploy`, `browser-verify`, `go-verify`, `docker-publish`, `python-verify`, `ops-verify`, `health-monitor`, `ai-eval`, `agent-solve`, `agent-router`) + self-CI (`ci.yml`) | Must pass `actionlint`, `shellcheck`, and `--workflows` with 0 errors |
| `scripts/` | Deploy/preview env & secret helpers, browser/header audit runners, and opt-in headless agent runners (`scripts/cf-env-secrets.mjs`, `scripts/check-live-headers.mjs`, `scripts/run-browser-audit.mjs`, `scripts/browser-audit-signals.mjs`, `scripts/browser-audit-screenshots.mjs`, `scripts/agent-prompt-builder.mjs`, `scripts/agent-providers.mjs`, `scripts/run-headless-agent.mjs`, `scripts/agent-router.mjs`) | Zero static third-party deps; `<= 350` logical lines target / `<= 400` ceiling |
| `skills/` | Bundled PM skills (`skills/spec-to-slice/SKILL.md`) shipped in `@apadgett/standards` | Valid YAML frontmatter; concise actionable steps |
| `templates/` | Canonical `AGENTS.md`, `ARCHITECTURE.md`, ADR, `<1s` `pre-commit` hook, and GitHub issue/PR templates (`templates/github/`) | Kept concise to minimize context bloat |

## 3. Package Export Topology
Node.js prohibits mixing top-level condition keys (`"biome"`) with subpath keys (`"./check"`) inside `package.json#exports`. Therefore `"."` exposes `{ "biome": "./biome-manifest.json", "default": "./src/check/index.mjs" }` alongside explicit subpath exports (`./biome`, `./biome-worker`, `./tsconfig/solid`, `./eslint-solid`, `./depcruise`, `./check`). This works simultaneously in Node ESM and Biome `2.6.11` (for both `@apadgett/standards/configs/base` and legacy `@apadgett/standards/biome`).

## 4. Release & Tagging Model
- Immutable semver tags (`v2.0.0`, `v2.1.0`, `v2.2.0`, `v2.2.1`, `v2.3.0`, `v2.4.0`, `v2.5.0`, `v2.6.0`) pin consumer `package.json` `@apadgett/standards` installs.
- Floating major tag (`v2`) tracks the latest compatible `v2.x.y` commit for workflow `uses:` references.
- `.github/workflows/ci.yml` gates every PR and push to `main`.
