# Architecture (`ARCHITECTURE.md`)

## 1. System Overview
- **Purpose:** `<One-sentence summary of what this repository owns and serves.>`
- **Runtime:** `<Cloudflare Workers / Go API / Python uv / Docker Compose>`
- **Entrypoints:** `<src/worker.ts, src/routes/, cmd/api/main.go, etc.>`

## 2. Module Layers & Dependency Direction
Dependencies must flow strictly downward (enforced via `dependency-cruiser` / `import-linter` / `golangci-lint depguard` and Biome `noImportCycles`):

```text
routes / handlers / CLI  ──▶  components / state / adapters
        │                                │
        ▼                                ▼
  application / services (I/O)  ──▶  domain (pure logic)
        │
        ▼
  db / providers  ──▶  shared leaf types
```

| Layer | Directory | Owns | Must Not Import |
| :--- | :--- | :--- | :--- |
| Entrypoints | `src/routes/` | HTTP/UI routing, input validation, auth gating | Raw SQL / provider internals |
| Services | `src/services/` | Domain logic, orchestration, pure math | UI components, route handlers |
| Persistence | `src/db/` | Schema, queries, migrations | Services, routes, UI |
| Providers | `src/providers/` | External API clients with timeouts & Zod validation | UI, routes |

## 3. Key Invariants
1. **Multi-tenant / Auth Isolation:** `<Describe principal scoping and authorization boundary.>`
2. **Data Integrity & Migrations:** `<Describe schema evolution and expand-and-contract rules.>`
3. **Reliability & Rollback:** `<Describe smoke checks, health endpoint, and rollback path.>`
4. **Testing Strategy:** Deterministic offline unit tests + domain-named invariant suites under `tests/invariants/`.

## 4. Architecture Decision Records
Record significant structural or tooling choices as append-only ADRs under `docs/adr/<NNNN-short-title>.md` following the shared `@apadgett/standards` ADR template.
