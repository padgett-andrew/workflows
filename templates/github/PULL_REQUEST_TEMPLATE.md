## Summary
<!-- 2–4 concise bullets explaining what changed and why. -->
- 

Closes #

## Verification
- [ ] Canonical repo verification passed (`npm run verify` or `make verify`)
- [ ] Targeted behavioral tests / evals added or updated and passing
- [ ] Zero tracked secrets (`.env`, `.env.*`, `.dev.vars`, keys, DBs)

## Risk & Boundary Check
- [ ] All changes stay strictly within the issue's `In scope` files (zero `Out of scope` edits)
- [ ] No unintended edits to sensitive paths (`schema`, `migration`/`drizzle`, `auth`, `billing`, `wrangler.jsonc`, `Dockerfile`, `.github/workflows/`, `enable-rls`, secrets)
- [ ] Architecture, docs, or ADR updated if contracts or boundaries changed

## Preview & Screenshots
<!-- Link Cloudflare Preview URL and attach desktop + mobile (`390x844`) Light & Dark screenshots from `browser-verify.yml` if UI changed; write "N/A — backend/config only" otherwise. -->
