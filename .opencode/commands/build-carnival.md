---
description: Start or resume the five-phase Carnival build with the supervisor.
agent: carnival-supervisor
subagent: false
---

Build the Carnival operations app from `docs/PROJECT_SPEC.md` and `AGENTS.md`. Start at the first unverified phase and delegate implementation and independent verification to the configured Carnival subagents. Use Bun, Next.js App Router, TypeScript, Neon PostgreSQL (`DB_URL` from `.env`), and Better Auth with organizations. In Phase 1, inspect the existing auth schema read-only, create and test additive migrations for the organization plugin, and preserve existing auth data. Confirm the Neon target before applying migrations there; use isolated PostgreSQL for fixtures, races, and smoke tests.

Implement and verify each phase in order. Resolve failures before advancing and record evidence in `docs/BUILD_PROGRESS.md`. Start writing and verifying the app now.
