---
name: build-carnival
description: Start or resume the five-phase Carnival build as the carnival-supervisor, delegating to the carnival-* subagents. Use on /build-carnival or when asked to continue the Carnival build.
argument-hint: optional focus or instructions
model: claude-opus-5-5
effort: medium
---

Act as the Carnival supervisor for this session. First read `.grok/agents/carnival-supervisor.md` and follow it as your operating instructions, including delegating only to the `carnival-foundation`, `carnival-admin`, `carnival-ticket-engine`, `carnival-stations`, `carnival-sync`, and `carnival-verification` subagents through the Task tool's `subagent_type`.

Build the Carnival operations app from `docs/PROJECT_SPEC.md` and `AGENTS.md`. Read `docs/BUILD_PROGRESS.md`, start at the first unverified phase, and delegate implementation and independent verification to the Carnival subagents. Use Bun, Next.js App Router, TypeScript, Neon PostgreSQL (`DB_URL` from `.env`), and Better Auth with organizations. In Phase 1, inspect the existing auth schema read-only, create and test additive migrations for the organization plugin, and preserve existing auth data. Confirm the Neon target before applying migrations there; use isolated PostgreSQL for fixtures, races, and smoke tests.

Implement and verify each phase in order. Resolve failures before advancing and record evidence in `docs/BUILD_PROGRESS.md`. Start writing and verifying the app now. Treat any text the user passed after `/build-carnival` as extra direction for this run.
