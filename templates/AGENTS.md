# Repository Engineering Standards (`AGENTS.md`)

**Stack:** `<Runtime / Framework>` · Deployed on `<Cloudflare Workers / Homelab / PyPI>` · Governance via [`@apadgett/standards`](https://github.com/padgett-andrew/workflows) (`v2`).

## 1. Architecture & Boundaries
- See `ARCHITECTURE.md` for layer boundaries, data flow, and decision records (`docs/adr/`).
- Keep source modules under `400` lines (`500`-line hard ceiling enforced by `padgett-check --sizes`).
- Separate pure domain computation from I/O, HTTP/RPC adapters, and external provider clients.
- Never duplicate shared lint, TypeScript, or design tokens locally — extend `@apadgett/standards` and `@apadgett/design`.

## 2. Security & Hygiene Guardrails
- Never commit `.env`, `.env.*` (except `.env.example`), `.dev.vars`, private keys, or local DB files.
- Keep secrets out of source code and test fixtures (enforced by `gitleaks` in pre-commit and CI).
- Enforce expand-and-contract database migrations (`-- safe-migration: <reason>` required for intentional drops).
- Maintain strict runtime parity between `.node-version`, `Dockerfile`, and `wrangler.jsonc`.

## 3. Single Canonical Verification Entrypoint
Run and pass before committing or opening a PR (identical to CI):

```bash
npm run verify
```

Fast inner-loop check while iterating:

```bash
npm run verify:fast
```

## 4. On-Demand References
- Architecture & invariants: `ARCHITECTURE.md`
- Decision records: `docs/adr/`
- Task workflows: `.agents/skills/`
