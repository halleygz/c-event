# Phase 4 station verification

This gate owns `carnival_verify_stations` on `127.0.0.1:55453` and the
eventual production Next server at `http://localhost:4320`. The harness
checks exact database name, PostgreSQL 17.12, and non-superuser ownership.
No workspace `DB_URL` or prior phase database is used.

## Prepare the stock and identities

```sh
bun tests/verification/stations-fixture.ts
# To replace only this disposable fixture:
bun tests/verification/stations-fixture.ts --reset
```

This runs the shipped migrations and owner bootstrap and provisions Better
Auth credential identities for two events. North has separately scoped
ring, wheel, main and satellite kitchen staff; two actors for each racing
operation; a seller; inactive and unassigned staff; a closed booth; and a
dual member with a different role in South. South has real station
memberships, including the same printed `RING-0001` code with a distinct
destination. The setup inserts only **available** physical stock and one
creation event per ticket, not synthetic fulfillment results.

After production starts, `seedLiveStationSales` uses real seller HTTP to
sell the case-specific tickets, including direct food orders, and to void
one mistaken sale and `BONUS-0001`. No direct SQL is needed to take
payment, create an order, award a claim, or mark a payout. Reserved cases:

| Stock | Evidence expected |
| --- | --- |
| `RING` | Same-ticket race and recorded prior actor/time; available, voided, and wrong-destination cases; wrong type; rollback; phone booth path. |
| `WHEEL` | Physical reward, bonus, and food voucher claims; one claim and payout per source; rollback; completion; prize/food phone paths. |
| `FOOD` | Direct delivery progression and duplicate handoff race; void-first and delivery-first races; different kitchen, rollback, and phone delivery. |
| `BONUS` / `SPARE` / `CHAIN` | Deliberately voided first printed bonus serial; verify allocation from the explicit batch only, with parent/prize flag and no cash. `CHAIN` supports a two-generation award and cascade. |
| `SOUTH` / overlapping `RING-0001` | Cross-org lookups, queues, and writes cannot access North's order, buyer, claim, or ticket; both organizations remain unchanged when denied. |

`stations-locks.ts` parks the first transaction after its fixture-targeted
ticket, claim, or order write, and witnesses both PostgreSQL backend IDs
and their blocking chain before releasing the transactions. A separate
test-only receipt trigger can force a late rollback of business rows and
audit together. Its targets are allowlisted and the trigger is removed
after each test. Test snapshots include both organizations, tickets,
claims, orders, append-only events, and receipts.

## Run the independent gate

An opt-in preflight dispatches loopback requests to exported route
functions without using `.next`:

```sh
bun --conditions=react-server tests/verification/phase4.ts --reset --handlers
```

That does not count as passing the production Next or mobile Chrome gate.
Run the full gate when `.next` and port `4320` are free:

```sh
export DB_URL='postgresql://carnival_test:local-carnival-test@127.0.0.1:55453/carnival_verify_stations'
export BETTER_AUTH_URL='http://localhost:4320'
export BETTER_AUTH_SECRET='carnival-phase-four-verification-only-nonproduction-secret'
export NEXT_TELEMETRY_DISABLED=1
bun install --frozen-lockfile
bun run check
bun run test
bun run build
bun tests/verification/phase4.ts --reset
```

Run individual checks by appending `auth`, `read`, `booth`, `physical`,
`bonus`, `chain`, `prize-rollback`, `direct`, `voucher`, `void-races`,
`kitchen-rollback`, or `browser`. The browser check uses installed
`/usr/bin/google-chrome`; it covers all three actual station pages at
320/390 px. It also drops the response to a real committed kitchen
delivery and retries the same key, org, and body, verifying the app
withholds handoff on both uncertainty and historical replay. Offline
behavior and the Phase 5 end-to-end smoke are intentionally out of scope.
