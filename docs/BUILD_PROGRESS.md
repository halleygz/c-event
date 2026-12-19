# Carnival build progress

Phase gates are checked in order. Database fixtures and destructive checks are for disposable PostgreSQL only.

- [ ] **1 — Foundation & database:** Scaffold, auth, schema, bootstrap, batch seeding, and [runbook](FOUNDATION.md) delivered. Bun 1.5.0 and Node 22; disposable Podman `carnival-isolated-postgres` (PostgreSQL 17.12), loopback port 55453, non-superuser test role. Owner, verifier, and lead use distinct databases. Foundation owner reported frozen install, check, unit tests, build, fresh/core-only migration, preserved legacy session and credentials, auth HTTP, concurrent batch retry, and immutable audit passing.
  - Supervisor reran authorization unit tests and fresh CLI migration. Verified the Neon-like pre-existing organization path on `carnival_lead_upgrade`: duplicate memberships rejected the DDL atomically; after removing only the duplicate fixture, both auth migrations were adopted, original auth rows remained unchanged, and the second apply was a no-op.
  - Independent gate running on `carnival_verify_{fresh,upgrade,mismatch}` with actual Next auth and Phase 1 endpoints, using `tests/verification/`. Do not start Phase 2 until the gate passes.
- [ ] **2 — Admin:** Not started.
- [ ] **3 — Seller:** Not started.
- [ ] **4 — Booth, prize desk, kitchen:** Not started.
- [ ] **5 — Reliability & smoke:** Not started.

**Neon:** Supervisor reran the read-only plan: adopt `001_auth_core.sql` and `002_auth_organization.sql` (both already present), apply `003_operations.sql` if approved. No Neon DDL has run and no Neon fixture data has been written. Do not apply without explicit target approval; do not use for smoke tests unless confirmed disposable.
