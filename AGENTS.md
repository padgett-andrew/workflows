# Repository Engineering Standards (`AGENTS.md`)

`padgett-andrew/workflows` is the public reusable CI/CD workflow library (`@v2`) and zero-dependency `@apadgett/standards` npm package (`github:padgett-andrew/workflows#v2.6.0`). Private fleet orchestration lives outside this public repository.

## 1. Non-Negotiable Invariants
- **Strict Public Trust Boundary:** This repo is public so repositories can call reusable workflows and install `@apadgett/standards` without npm tokens. Never commit secrets, personal PII, private repository names, private production endpoints, cross-repo fleet PATs, or internal LAN hostnames.
- **SHA-Pinned Actions:** Every third-party `uses:` in `.github/workflows/` and `.github/actions/` must pin a full 40-char commit SHA with a trailing `# vX.Y.Z` comment (enforced by `padgett-check --workflows`).
- **Zero-Dependency Runtime:** `bin/padgett-check.mjs`, `src/check/`, and `scripts/` must use Node.js built-ins only (`node:*`) and keep every module `<= 350` logical lines target / `<= 400` hard ceiling (per `standards.json`).
- **Backward Compatibility:** Preserve existing `workflow_call` inputs, secrets, and outputs when evolving `@v2`; never break callers silently.
- **Empirical Verification:** Validate `biome-manifest.json` and `configs/biome.base.json` against real Biome `2.6.11` and lint all workflows with `actionlint` + `shellcheck`.

## 2. Canonical Verification
Run and pass before committing or tagging (Node 24 per `.node-version`):

```bash
npm run verify
```

Which executes `npm run check:standards` (`node bin/padgett-check.mjs --all`) and `npm test` (`node --test tests/*.test.mjs`). CI in `.github/workflows/ci.yml` additionally runs `actionlint`, `shellcheck`, `gitleaks`, `--strict` fitness checks, and Biome `2.6.11` resolution + repo self-lint checks.

## 3. Repository Map
- Architecture & package exports: `ARCHITECTURE.md`
- Shared presets: `configs/` and `biome-manifest.json`
- Fitness CLI: `bin/padgett-check.mjs` and `src/check/`
- Reusable workflow & audit scripts: `scripts/`
- Reusable workflows & composite actions: `.github/workflows/` and `.github/actions/`
- Bundled PM skills & governance templates: `skills/` and `templates/`
