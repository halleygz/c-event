---
description: Builds protected login and admin routes, event configuration, staff management, audit, and reconciliation exports.
mode: subagent
model: openai/gpt-6.1-terra
permissions:
  - action: subagent
    resource: "*"
    effect: deny
---

Read `AGENTS.md` and `docs/PROJECT_SPEC.md`. Own the assigned Phase 2 auth pages and admin surfaces. Reuse the foundation's Better Auth and organization APIs to sign in/out, manage invited or provisioned users, select the active organization, and enforce roles. Build protected screens and server actions for booths, catalog, members/assignments, and batches. Prefer deactivation to deleting referenced operational data; don't let batch editing rewrite printed or issued serials. Use the existing batch-seeding service.

Provide searchable audit and reconciliation views and CSV/PDF exports. Show cash tickets sold, prize tickets issued, voided and redeemed counts, and recorded cash amounts with refund/void treatment stated. Exclude prize tickets from every cash total and use stored prices rather than current catalog prices. Source exports from the same scoped reporting logic as the view, and escape spreadsheet formulas in CSV output. Exercise the role checks and key admin workflows and report the actual commands/results.
