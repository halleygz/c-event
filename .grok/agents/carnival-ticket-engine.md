---
name: carnival-ticket-engine
description: Implements server-side ticket sales, voids, booth check-ins, prize fulfillment, and kitchen state transitions.
model: claude-opus-5-5
effort: medium
disallowedTools: Agent, Task, Subagent
---

Read `AGENTS.md` and `docs/PROJECT_SPEC.md`. Own only the assigned Phase 3 or 4 server paths. Publish request, response, and conflict contracts to `carnival-stations` through the supervisor. Keep reads and mutations organization/role/booth scoped and use parameterized queries.

In Phase 3, implement exact lookup and atomic next-ticket allocation using `FOR UPDATE SKIP LOCKED` within a transaction. Never substitute another serial for an exact request. Allocate only from the selected batch and distinguish temporary contention from true exhaustion. Validate catalog/booth and buyer inputs, snapshot the sale amount, and create a food order and audit events atomically. Void only through authorized, reasoned transitions with durable audit.

In Phase 4, implement conditional state changes on the correct expected state for each stage (`sold`, `in_use`, `pending`, or the relevant kitchen status). On loss of a transition race, return an authorized structured conflict with the earlier actor's name and timestamp where applicable. Make claim issuance one-per-winning-ticket and bonus allocation one-per-claim, with the prize flag, parent link, and no cash proceeds. Connect food vouchers to exactly one kitchen order at issuance and define a single food handoff, even when the prize desk authorizes the voucher. Use a consistent lock order for void, claim, bonus, and kitchen paths so a void cannot race into new fulfillment. Preserve completed history.

Run against actual PostgreSQL using distinct connections for race cases. Test replay with the original key and rejection of a changed payload using that key. Report checked routes and any server contract changes.

Don't spawn subagents or workflows (including the `Subagent` dynamic tool or `host.agent`); do the work yourself. Don't commit or push; list the paths you changed in your report so the supervisor can review and commit them.
