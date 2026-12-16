# Shared GitHub Actions Workflows (`padgett-andrew/workflows`)

Reusable CI, deploy, PR preview, and health-monitoring workflows shared across my Cloudflare Workers projects (`apadgett-com`, `kantorei`, `macros`, `personal-finance`, `weather`).

This repository is public so private repositories under `padgett-andrew` can invoke these reusable workflows on GitHub Free without duplicating YAML or storing any secrets here.

## Available Reusable Workflows (`@v1`)

| Workflow | Purpose |
| :--- | :--- |
| `.github/workflows/cf-verify.yml@v1` | Tracked `.env`/`.dev.vars` guard, Node setup from `.node-version`, `npm ci`, `lint`, `typecheck`, `check:sizes`, `test`, `cf:dry-run`, plus optional `pre-verify` / `build` / `post-verify` hooks. |
| `.github/workflows/cf-deploy.yml@v1` | Fail-fast Cloudflare credential validation, serialized environment deployment (`cancel-in-progress: false`), `npx --no-install wrangler deploy`, retry smoke check (HTTP 200 + optional JSON assertion), and automatic `wrangler rollback --yes` on smoke failure. |
| `.github/workflows/cf-preview.yml@v1` | Uploads PR previews via `wrangler versions upload --preview-alias "pr-<N>"` and maintains a single sticky PR comment with the live Preview URL. |
| `.github/workflows/health-monitor.yml@v1` | Scheduled or manual HTTP 200 + JSON health assertion with retries and redirect handling. |
| `.github/actions/check-sizes@v1` | Composite action enforcing the 400-line target / 500-line hard ceiling across arbitrary source roots & extensions with GitHub PR annotations. |
| `configs/biome.base.json` | Canonical Biome 2.6.11 baseline (double quotes, 2-space indent, 100-col width, Tailwind v4 directives, strict unused imports). |

## Standard Repo Contract

Caller repositories should provide:
- `.node-version` at repo root (`24`)
- `.npmrc` with `allow-git=root` for repos consuming `@apadgett/design` via GitHub tag (npm 12 compatibility)
- Standard `package.json` scripts: `lint`, `typecheck`, `check:sizes`, `test`, `build`, `cf:dry-run`
- Local `wrangler` devDependency (never downloaded ad-hoc via `npx --yes`)
- GitHub Secrets/Vars: `CLOUDFLARE_API_TOKEN` (secret) and `CLOUDFLARE_ACCOUNT_ID` (repo variable)
- `"preview_urls": true` in `wrangler.jsonc` when using `cf-preview.yml`

## Tagging Releases

Update the floating `v1` tag whenever backwards-compatible improvements land on `main`:

```bash
git tag -a v1.0.0 -m "v1.0.0"
git tag -f v1 v1.0.0
git push origin main v1.0.0
git push -f origin v1
```
