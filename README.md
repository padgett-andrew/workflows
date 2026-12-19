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
    "@apadgett/standards": "github:padgett-andrew/workflows#v2.0.0"
  }
}
```

### Extending Shared Presets
- **Biome 2.6 (`biome.json`):**
  - Canonical manifest: `"extends": ["@apadgett/standards/configs/base"]` (add `"@apadgett/standards/configs/worker"` for Cloudflare Workers runtime `noNodejsModules` enforcement)
  - Direct subpath (legacy compat): `"extends": ["@apadgett/standards/biome"]`
- **TypeScript (`tsconfig.json`):** `"extends": "@apadgett/standards/tsconfig/solid"` (or `base` / `astro`)
- **SolidJS 2.0 ESLint (`eslint.config.mjs`):** `import { createSolidEslintConfig } from "@apadgett/standards/eslint-solid"; export default createSolidEslintConfig();`
- **Dependency Cruiser (`.dependency-cruiser.cjs`):** `const { createDepcruiseConfig } = require("@apadgett/standards/depcruise");`
- **Renovate (`renovate.json`):** `"extends": ["github>padgett-andrew/workflows//configs/renovate.json"]`
- **Python / Go / Secrets reference configs:** `configs/ruff.base.toml`, `configs/golangci.base.yml`, `configs/gitleaks.toml`

## Fitness CLI (`npx padgett-check`)

Zero-dependency ESM CLI driven by an optional repo-root `standards.json`:

```bash
npx padgett-check --all          # Run sizes, hygiene, docs, and migrations checks
npx padgett-check --sizes        # 400-line warn / 500-line ceiling (with ratchet allowlist)
npx padgett-check --hygiene      # Forbidden tracked files, Node/Docker parity, Wrangler guards
npx padgett-check --docs         # Verify backticked repo paths, npm scripts, and Make targets
npx padgett-check --migrations   # Expand-and-contract SQL guard (Drizzle + Goose Up-section)
```

Every failure prints self-remediating output:
`[RULE_ID] path:line — What violated -> Why it matters -> Exact fix`

## Reusable Workflows & Actions (`@v2`)

| Workflow / Action | Purpose |
| :--- | :--- |
| `.github/workflows/cf-verify.yml@v2` | Forbidden-file guard, SHA256-verified `gitleaks`, Node setup, unified `verify-command` (or granular lint/typecheck/sizes/build/test/dry-run). |
| `.github/workflows/cf-preview.yml@v2` | Uploads PR previews (`pr-<N>`) and maintains a sticky PR comment via shared `cf-preview-core`. |
| `.github/workflows/cf-deploy.yml@v2` | Credential check, optional `pre-deploy-command` (e.g. DB migrations), multiline-safe secret masking, atomic `wrangler deploy --secrets-file`, smoke check + auto-rollback. |
| `.github/workflows/go-verify.yml@v2` | `gitleaks`, Go setup, pinned `golangci-lint`, OpenAPI drift, size check, `-race` tests, optional PostgreSQL 17 service container. |
| `.github/workflows/docker-publish.yml@v2` | Multi-arch (`linux/amd64,linux/arm64`) GHCR build & push (`sha-<short>`, optional `latest`/semver) + signed GitHub provenance attestation. |
| `.github/workflows/python-verify.yml@v2` | `gitleaks`, `uv sync --frozen`, `ruff check`, `ruff format --check`, optional `import-linter`, size check, `pytest`. |
| `.github/workflows/ops-verify.yml@v2` | `gitleaks`, pinned `actionlint`, `shellcheck`, optional `shfmt`, Docker Compose `config -q` validation, custom DR/parity check. |
| `.github/workflows/health-monitor.yml@v2` | Single-endpoint HTTP 200 + JSON field assertion with retries. |
| `.github/workflows/portfolio-health.yml` | Daily scheduled matrix monitoring all live public portfolio endpoints. |
| `.github/workflows/portfolio-audit.yml` | Weekly cross-repo drift audit across the 10 active repos in `configs/portfolio.json`. |
| `.github/actions/check-sizes@v2` | Composite action delegating to `bin/padgett-check.mjs --sizes`. |
| `.github/actions/gitleaks-scan@v2` | SHA256-verified `gitleaks` working-tree scan using repo config or `configs/gitleaks.toml`. |

## Templates & Shared Agent Skills
- `templates/AGENTS.md` (`<= 55L` skeleton, including the always-on **End-User Value Test** copy-restraint invariant)
- `templates/ARCHITECTURE.md` (`<= 70L` skeleton)
- `templates/adr-template.md`
- `templates/pre-commit` (`<1s` staged forbidden-file + `gitleaks` hook)

Web apps consuming `@apadgett/design` can expose its bundled skills (including `copy-restraint`) via `.agents/skills.json`:

```json
{
  "entries": [
    { "path": "node_modules/@apadgett/design/skills" }
  ]
}
```

## Tagging Releases

```bash
git tag -a v2.0.0 -m "v2.0.0"
git tag -f v2 v2.0.0
git push origin main v2.0.0
git push -f origin v2
```
