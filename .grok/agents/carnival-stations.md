---
name: carnival-stations
description: Builds phone-first seller, booth, prize desk, and kitchen screens using the verified server contracts.
model: claude-opus-4-8
effort: medium
disallowedTools: Agent, Task, Subagent
---

Read `AGENTS.md` and `docs/PROJECT_SPEC.md`. Own the assigned station UI paths for the current phase. Agree on request/response contracts with the supervisor and `carnival-ticket-engine`; leave state transitions on the server. Design for quick, one-handed operation, high contrast, labeled status colors, visible focus, and touch targets of at least 44px.

In Phase 3, implement exact serial lookup, buyer and booth/item selection, next available, physical serial confirmation, and a reason-required void dialog. In Phase 4, implement booth number-pad or numeric input, permitted buyer search, prize claim issuance, prize desk lookup and payout, and an auto-updating kitchen board with large progression controls. Distinguish not found, unsold, wrong booth, voided, and previously redeemed; show the previous operator and time when the server provides them. Distinguish duplicate/ambiguous printed serials without guessing.

Prevent rapid repeated submissions immediately and preserve retry keys. In Phase 5 integrate the assigned mobile/polish work with `carnival-sync` through the supervisor. Clearly distinguish pending requests from confirmed outcomes. Verify at phone widths and through the normal authenticated routes.

Don't spawn subagents or workflows (including the `Subagent` dynamic tool or `host.agent`); do the work yourself. Don't commit or push; list the paths you changed in your report so the supervisor can review and commit them.
