# Carnival project instructions

Read [the original project brief](docs/PROJECT_SPEC.md) before changing the application. It defines the five phases, requirements, and smoke test. This file adds the required stack and implementation decisions; the supervisor coordinates the phases in order.

## Agent team

The build runs as a supervisor plus phase subagents, defined for Grok Build in `.grok/agents/` (mirroring the original `.opencode/agents/`). Start or resume it with `/build-carnival`, which makes the main session act as `carnival-supervisor`. The supervisor delegates only to `carnival-foundation`, `carnival-admin`, `carnival-ticket-engine`, `carnival-stations`, `carnival-sync`, and `carnival-verification`; those subagents don't spawn their own. `docs/BUILD_PROGRESS.md` is the resume point and records the active phase, gate evidence, and assigned test databases and ports.

## Stack and Neon integration

- Use Bun for dependency management, scripts, and tests. Build with Next.js App Router and TypeScript. Use PostgreSQL on Neon with a server-only driver that supports multi-statement transactions on one connection.
- The existing `.env` supplies `DB_URL`. Use that exact name in application and migration configuration. Let Bun/Next.js load it; never print, commit, or copy its value to logs, prompts, or the browser. Preserve `.env` and the secret ignore rules when scaffolding. Document Better Auth settings and placeholders in `.env.example`.
- Use Better Auth for account provisioning, email/password sign-in, sessions, and organization membership and roles. Use `organization()` and `organizationClient()` and a server-verified active organization. Treat an organization as the event's data boundary. Keep operational roles on Better Auth memberships; keep active status and optional booth assignment in org-scoped staff data linked to the Better Auth identity. No parallel password, session, or role store. Email/password satisfies the brief's login choice.
- Neon already has basic Better Auth tables. Inspect the actual names, columns, key types, and constraints read-only before generating reviewed, versioned migrations from the pinned Better Auth configuration. Add missing organization, member, and invitation tables and the active-organization session field using the configured names and types; include optional plugin schema only for enabled features. Preserve existing users, sessions, accounts, and verification data. Verify both a basic-auth upgrade and fresh-install path on isolated PostgreSQL. Apply additive migrations to the supplied target only after its use for DDL is confirmed. Run fixtures, races, and smoke tests against a disposable database or confirmed test branch.

## Shared application rules

- Authorize every server read and mutation against the current session, active membership, role, organization, and applicable booth assignment. Scope database queries and relationships accordingly. A wrong-booth result can disclose the destination booth within the same event without exposing the other booth's buyer or transaction details.
- Put status changes, side effects, audit entries, and idempotency receipts in the same transaction. Introduce server-side idempotency with the first operational mutations so later offline replay can use it directly. Disabling a button is feedback; the database enforces uniqueness and transitions.
- Use printed prefixes to distinguish overlapping serials, or reject overlapping ranges where tickets carry only the serial. Never guess on ambiguous lookup. Hand out the specific confirmed physical ticket after a sale or bonus allocation. A pending offline action never authorizes accepting a ticket or handing over a new ticket, food, or prize.
- Preserve the history of completed operations. Voiding prevents new use and blocks outstanding dependent fulfillment in the same transaction. Reconciliation uses recorded sale amounts and distinct cash/prize provenance so catalog edits or later status changes cannot rewrite past cash sales. Report voids/refunds explicitly.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
