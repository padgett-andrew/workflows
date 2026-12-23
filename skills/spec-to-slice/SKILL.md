---
name: spec-to-slice
description: Turn a product idea or feature request into grounded acceptance criteria, conflict-free vertical slices, and agent-ready GitHub issues across Andrew's portfolio repositories. Use before scoping any multi-file feature, UX change, or autonomous agent task.
---

# Spec to Slice — Portfolio PM Workflow

Use this 5-step workflow to convert a feature idea into small, verifiable, agent-ready vertical slices without breaking architecture invariants, behavioral design principles, or parallel execution boundaries.

---

## Step 1: Ground & Challenge

Before writing a spec or creating issues, read the target repository's source-of-truth context:

1. **Repo engineering & architecture standards:** `AGENTS.md`, `ARCHITECTURE.md`, and relevant `docs/adr/` records.
2. **Design system rules:** `node_modules/@apadgett/design/DESIGN.md` (or local `DESIGN.md` / `src/styles/global.css`) — accent palette, max 1 tonal containment level, mobile touch targets (`>=44px`), `16px` mobile inputs, Light/Dark WCAG 2.1 AA contrast.
3. **Domain psychology docs (when present):**
   - `docs/financial-psychology.md` (Personal Finance — anti-panic framing, calm wealth, position vs. momentum, pre-commitment over willpower)
   - `docs/health-psychology.md` (Macros — flexible restraint, protein-first hierarchy, EWMA trends, training as fueling never punishment)

Then run two mandatory challenge gates:

- **End-User Value Test (`copy-restraint`):** Ask of every proposed screen, metric, card, and label: *"Does this make sense in context for the person on this screen, and does it add genuine value or understanding?"* Cut version trivia, internal plumbing, redundant stat strips, and unbuilt teasers before scoping.
- **Zero-AI-by-Default Restraint Check:** Default to **no LLM**. Ask whether deterministic math, a clearer default, a small rule engine, or better UI hierarchy solves 90%+ of the problem without AI latency, cost, or non-deterministic drift. Add an LLM surface only when unstructured input or synthesis genuinely requires it—and pair every AI surface with offline contract evals (`ai-eval.yml`).

If the idea fails either gate, narrow or kill it now.

---

## Step 2: Executable Acceptance Criteria First

Define concrete, failing behavioral checks **before** drafting implementation slices. Every slice must point to at least one executable proof:

- **UI / user-flow changes:** A Playwright persona journey or viewport/theme assertion (desktop + `390x844` mobile, Light & Dark modes, keyboard/a11y check, zero console errors).
- **API / domain / schema changes:** A unit or contract test asserting exact inputs, invariants, tenant isolation (`householdId` / `requirePrincipal`), error shapes, and edge cases.
- **AI / prompt / coaching changes:** Offline deterministic eval cases (schema validation, tone/psychology rubric, refusal/fallback behavior) runnable via `npm run eval:ai` (`AI_EVAL_MODE=offline`) plus optional `live-canary` regression cases.

Avoid vague criteria like *"UI looks clean"* or *"works as expected"*. Write pass/fail statements an automated check can verify.

---

## Step 3: Conflict-Free Vertical Slicing

Split the work into **2–5 independent vertical slices** that can be implemented and reviewed cleanly—and run in parallel without merge conflicts.

### Shared Lock-File Discipline
Guarantee **zero parallel edits** to shared lock and registry files across concurrent slices:

- Database schemas & migration journals: `src/db/schema*.ts`, `drizzle/meta/_journal.json`, `scripts/enable-rls.ts`, Goose migration sequence files
- Runtime & deploy manifests: `wrangler.jsonc`, `package.json`, `package-lock.json`, `go.mod`, `uv.lock`
- Generated API specs: `openapi.json`, `src/types/openapi.gen.ts`
- Control-plane workflows: `.github/workflows/**`, `.githooks/**`

**Slicing rules:**
- If a feature requires a schema, dependency, or contract change, isolate it in **Slice 1 (Foundation / Contract)** and merge it first; mark downstream slices blocked until Slice 1 lands.
- Keep each downstream slice strictly scoped to disjoint directories/modules (e.g., `src/services/foo/**` vs. `src/components/bar/**`) and list every neighbor's files plus shared lock files under `Out of scope (do not modify):`.
- Target `<= 400` logical lines per touched file and keep every slice small enough to verify with the repo's single canonical command (`npm run verify` or `make verify`).

---

## Step 4: Emit Agent-Ready GitHub Issues

For each slice, emit an exact `gh issue create` command formatted with the canonical `templates/github/ISSUE_TEMPLATE/agent_task.md` structure so `scripts/agent-prompt-builder.mjs` and `agent-solve.yml` can execute it deterministically.

Required sections in every emitted issue body:
1. `## Goal & User Outcome`
2. `## Behavioral Acceptance Criteria / Evals`
3. `## Scope & File Boundaries` with explicit `**In scope:**` and `**Out of scope (do not modify):**` bullet lists (backticked paths/globs parsed directly by `agent-prompt-builder.mjs` as hard forbidden-path guards)
4. `## Verification` (repo's canonical `verify` command + targeted test/eval command)
5. `## Automerge Eligibility` (explicitly mark `No — human review required` for any slice touching schema, migrations, auth, billing, `wrangler.jsonc`, `Dockerfile`, `.github/`, `enable-rls`, or secrets; mark `Eligible` only for low-risk `chore`/`drift`/`docs`/`agent-automerge` slices)

### Example Command Template

```bash
gh issue create \
  --repo padgett-andrew/<repo> \
  --title "[Slice 1] <concise user-facing outcome>" \
  --label "ready-for-agent" \
  --body "$(cat <<'EOF'
## Goal & User Outcome
<1–2 sentences describing the concrete user outcome.>

## Behavioral Acceptance Criteria / Evals
- [ ] <Failing behavioral test / Playwright journey / API contract / AI eval case>
- [ ] <Edge case or domain psychology invariant verified>

## Scope & File Boundaries

**In scope:**
- `src/<module>/**`
- `tests/<module>.test.ts`

**Out of scope (do not modify):**
- `src/db/schema*.ts`
- `drizzle/meta/_journal.json`
- `wrangler.jsonc`
- `package.json`
- `openapi.json`
- `.github/workflows/**`

## Verification
- [ ] Targeted behavioral test/eval passes
- [ ] Canonical repo verification passes (`npm run verify` or `make verify`)

## Automerge Eligibility
- **Eligible:** No — feature slice requires human review (schema/auth/billing/wrangler/workflows are always ineligible).
EOF
)"
```

Assign each created issue to the portfolio GitHub Project in **`Spec`** (when awaiting human approval or blocked on Slice 1) or **`Ready for Agent`** (when dependencies are merged and ready for `agent-solve.yml` pickup with label `ready-for-agent`).

---

## Step 5: Optional 2-Variant UX Spike

Reserve this step for **high-judgment UX decisions** (new primary hubs, dense chart layouts, onboarding flows, or delicate behavioral framing) where a single static spec risks missing the right feel:

1. Create two lightweight, time-boxed preview branches (`spike/<topic>-a` and `spike/<topic>-b`) testing genuinely distinct layout or interaction hypotheses—not minor color tweaks.
2. Open draft PRs so `cf-preview.yml` + `browser-verify.yml` generate live previews and capture **desktop + mobile (`390x844`) Light & Dark screenshots** for both variants.
3. Compare screenshots side-by-side against `DESIGN.md`, `copy-restraint`, and domain psychology principles.
4. Pick the winning direction (or synthesize the best elements), close the rejected draft PR, and lock the final `Ready for Agent` vertical slice issues from Step 4.
