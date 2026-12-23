---
name: Agent Task
about: Well-scoped vertical slice ready for an autonomous agent or solo founder to implement
title: "[Task] "
labels: ["ready-for-agent"]
assignees: []
---

## Goal & User Outcome
<!-- 1–2 sentences: what concrete user-facing or engineering outcome is true when this slice lands? -->

## Behavioral Acceptance Criteria / Evals
<!-- Define concrete, executable checks (Playwright persona journey, unit/contract test, or AI eval case) -->
- [ ] 
- [ ] 
- [ ] 

## Scope & File Boundaries
<!-- List shared lock files (`schema*.ts`, `drizzle/meta/_journal.json`, `openapi.json`) and sibling slice paths under Out of scope; parsed by `agent-prompt-builder.mjs` as a hard forbidden-path guard. -->

**In scope:**
- `src/...`
- `tests/...`

**Out of scope (do not modify):**
- `wrangler.jsonc`
- `package.json`
- `.github/workflows/**`

## Verification
- [ ] New or updated behavioral tests / evals pass
- [ ] Canonical repo verification passes (`npm run verify` or `make verify`)
- [ ] UI verified on desktop + mobile (`390x844`) in Light & Dark themes (if applicable)

## Automerge Eligibility
<!-- Low-risk slices only (`chore`, `drift`, `docs`, or explicit `agent-automerge` opt-in). Changes touching schema, migrations/drizzle, auth, billing, wrangler, Dockerfile, `.github/` workflows, `enable-rls`, or secrets are ALWAYS ineligible for automerge. -->
- [ ] **Ineligible — human review required** (default; mandatory if touching schema, auth, billing, wrangler, workflows, migrations, or secrets)
- [ ] **Eligible for automerge** (low-risk `chore` / `drift` / `docs` / `agent-automerge` slice with zero sensitive paths)
