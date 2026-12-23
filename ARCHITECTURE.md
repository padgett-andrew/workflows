# Architecture (`ARCHITECTURE.md`)

## 1. Dual-Use Control Plane
`padgett-andrew/workflows` serves two roles in lockstep without creating a third shared repository:
1. **GitHub Actions Reusable Workflows & Composite Actions (`@v2`):** CI, preview, screenshot-backed browser audits, atomic deploy/rollback, Docker/GHCR publishing, ops validation, headless agent execution, Projects v2 sync, AI evals, and fleet propagation under `.github/workflows/` and `.github/actions/`.
2. **Installable Standards Package (`@apadgett/standards`):** Shared lint, TypeScript, dependency-cruiser, Ruff, golangci-lint, gitleaks, and Renovate presets, bundled PM skills (`skills/`), and the `padgett-check` CLI installed via `github:padgett-andrew/workflows#v2.4.0` (with `.npmrc` `allow-git=root`).

## 2. Package Layout & Boundaries

| Path | Responsibility | Constraints |
| :--- | :--- | :--- |
| `biome-manifest.json` | Biome `>=2.6` config manifest exposed via `exports["."].biome` | Must stay compatible with `exports["./biome"]` |
| `configs/` | Shared presets (`biome`, `tsconfig`, `eslint-solid`, `depcruise`, `ruff`, `golangci`, `clippy`, `gitleaks`, `renovate`, `portfolio.json`) | Pure declarative configs or zero-dep factories |
| `bin/padgett-check.mjs` | Thin CLI argument parser and exit-code/annotation adapter | No check logic; delegates to `src/check/` |
| `src/check/` | Modular fitness checkers (`sizes`, `size-metrics`, `size-growth`, `hygiene`, `wrangler`, `docs`, `migrations`, `workflows`, `config`, `config-validate`, `format`, `glob`) | Node built-ins only; `<= 350` lines target / `<= 400` ceiling |
| `.github/actions/` | Reusable composite actions (`actionlint-scan`, `agent-solve-core`, `browser-verify-core`, `cf-preview-core`, `check-sizes`, `gitleaks-scan`, `go-verify-core`) | SHA-pinned actions; SHA256-verified binaries (amd64 + arm64) |
| `.github/workflows/` | Reusable stack & delivery workflows (`cf-*`, `browser-verify`, `go-verify`, `docker-publish`, `python-verify`, `ops-verify`, `health-monitor`, `agent-solve`, `agent-router`, `pr-autofix`, `project-sync`, `ai-eval`) + self-CI & portfolio monitors (`portfolio-audit`, `portfolio-health`, `portfolio-propagate`) | Must pass `actionlint`, `shellcheck`, and `--workflows` with 0 errors |
| `scripts/` | Portfolio, browser, project-sync, and headless agent scripts (`scripts/portfolio-audit.mjs`, `scripts/portfolio-propagate.mjs`, `scripts/check-live-headers.mjs`, `scripts/run-browser-audit.mjs`, `scripts/browser-audit-signals.mjs`, `scripts/browser-audit-screenshots.mjs`, `scripts/agent-prompt-builder.mjs`, `scripts/run-headless-agent.mjs`, `scripts/agent-router.mjs`, `scripts/pr-autofix.mjs`, `scripts/sync-project-status.mjs`, `scripts/bootstrap-project.mjs`) | Zero static third-party deps; `<= 350` lines target / `<= 400` ceiling |
| `skills/` | Bundled portfolio PM skills (`skills/spec-to-slice/SKILL.md`) shipped in `@apadgett/standards` | Valid YAML frontmatter; concise actionable steps |
| `templates/` | Canonical `AGENTS.md`, `ARCHITECTURE.md`, ADR, `<1s` `pre-commit` hook, and GitHub issue/PR templates (`templates/github/`) | Kept concise to minimize context bloat |

## 3. Package Export Topology
Node.js prohibits mixing top-level condition keys (`"biome"`) with subpath keys (`"./check"`) inside `package.json#exports`. Therefore `"."` exposes `{ "biome": "./biome-manifest.json", "default": "./src/check/index.mjs" }` alongside explicit subpath exports (`./biome`, `./biome-worker`, `./tsconfig/*`, `./eslint-solid`, `./depcruise`, `./check`). This works simultaneously in Node ESM and Biome `2.6.11` (for both `@apadgett/standards/configs/base` and legacy `@apadgett/standards/biome`).

## 4. Release & Tagging Model
- Immutable semver tags (`v2.0.0`, `v2.1.0`, `v2.2.0`, `v2.2.1`, `v2.3.0`, `v2.4.0`) pin consumer `package.json` `@apadgett/standards` installs.
- Floating major tag (`v2`) tracks the latest compatible `v2.x.y` commit for workflow `uses:` references.
- `.github/workflows/ci.yml` gates every PR and push to `main`.
