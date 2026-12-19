# Carnival build progress

Phase gates are checked in order. Database fixtures and destructive checks are for disposable PostgreSQL only.

- [ ] **1 — Foundation & database:** Started from the brief and agent configuration; no prior app or gate evidence. Bun 1.5.0 and Node 22 are available. `carnival-foundation` owns implementation; `carnival-verification` owns independent integration checks. Disposable Podman `carnival-isolated-postgres` (PostgreSQL 17.12) is reachable via loopback port 55453; separate owner-only working databases `carnival_foundation_{fresh,upgrade}`, `carnival_verify_{fresh,upgrade,mismatch}`, and `carnival_lead_{fresh,upgrade}` use a non-superuser test role. Verified connectivity with a real SQL query. Migration and authorization checks pending.
  - Independent harness: `tests/verification/isolated.ts` and `tests/verification/README.md`. All verifier databases started empty; normalized dumps were repeatable. The gate is waiting on actual migration and auth entry points, not on test infrastructure.
- [ ] **2 — Admin:** Not started.
- [ ] **3 — Seller:** Not started.
- [ ] **4 — Booth, prize desk, kitchen:** Not started.
- [ ] **5 — Reliability & smoke:** Not started.

**Neon:** Existing `DB_URL` is read-only for schema inspection during development. Do not run DDL on it without explicit target approval. Do not run fixtures or smoke tests on it unless it is confirmed disposable.
