# Phase 3 independent seller verification

The seller harness is restricted to `carnival_verify_seller` on
`127.0.0.1:55453` (PostgreSQL 17.12, non-superuser owner) and the future
production Next process on `http://localhost:4316`. It does not use the
workspace `DB_URL` or either previous phase's verification database.

## Prepare or reset the known fixture

```sh
bun tests/verification/seller-fixture.ts
# Or, to replace fixtures in the dedicated local seller database only:
bun tests/verification/seller-fixture.ts --reset
```

The script runs the shipped migrator and owner bootstrap, creates real
Better Auth credentials for the sellers and negative identities, seeds
inventory with a `created` audit event per ticket, and validates the data
through PostgreSQL. It never starts or builds Next.

| Stock | Purpose |
| --- | --- |
| `NEXT` 1–3 | Park the first update on serial 1; competing next sale must commit serial 2 while serial 1 remains locked. |
| `EXACT` 1–4 | Race on serial 1 with other serials available. A loss must not assign a substitute. |
| `BUSY` 1 | Hold its row in a separate connection to prove temporary contention; retry and consume it, then prove exhaustion. |
| `REPLAY` 1–3 / `DIFFER` 1–2 | Same-actor, separate signed sessions race the same key with identical or changed payload. |
| `MENU` 1–4 | Food sale, late receipt failure, retry, catalog repricing, refund/void, order cancellation, and no reuse. |
| `PHONE` 1–4 | Reserved for Chrome phone viewport exact/next workflow. |
| `HIST` and `SOUTH` | Known sold, redeemed, available and unsold-void examples. `HIST-0001` exists in both events with different owners/destinations/buyers; `SOUTH-0001` exists only in South. |
| Bare `0009`–`0010` | Serial-only inventory without guessing a prefix; no bare `0001` exists. |

`seller-http.ts` sends real requests with Better Auth cookies, app origin and
idempotency headers and reads persisted ticket/order/event/receipt graphs.
`seller-locks.ts` parks the primary HTTP mutation at an AFTER ticket-update
fixture trigger, and uses PostgreSQL `pg_blocking_pids` to prove the
contender's backend is separate where it must wait. The next-sale test
requires the contender to commit *before* that lock is released. A
separate disposable fixture trigger can raise SQLSTATE `40001` just before
the food sale receipt is completed, so the transaction rollback must undo
the ticket, order, events and receipt together. The helpers remove these
test-only triggers on completion.

## Run the independent gate

While another agent owns `.next`, the server preflight can dispatch real
loopback HTTP requests to the exported seller, Better Auth, and admin
catalog route functions:

```sh
bun --conditions=react-server tests/verification/phase3.ts --reset --handlers
```

That exercises PostgreSQL and the real route code but **does not** check
Next routing, the production bundle, or the browser. After `.next` ownership
is handed over, run the full gate with port `4316` free:

```sh
export DB_URL='postgresql://carnival_test:local-carnival-test@127.0.0.1:55453/carnival_verify_seller'
export BETTER_AUTH_URL='http://localhost:4316'
export BETTER_AUTH_SECRET='carnival-phase-three-verification-only-nonproduction-secret'
export NEXT_TELEMETRY_DISABLED=1
bun install --frozen-lockfile
bun run check
bun run test
bun run build
bun tests/verification/phase3.ts --reset
```

Select checks by appending `auth`, `read`, `next`, `exact`, `idempotency`,
`busy`, `pricing`, `food`, `unsold`, or `browser`. The browser check starts
the installed `/usr/bin/google-chrome` with a touch-enabled phone viewport,
uses the actual `/seller` page, and confirms exact and next physical codes,
menu price, signed-org write intent, buyer lookup, void reason, refund, and
persisted kitchen cancellation. At 320 px it also lets a real sale commit
while dropping the response to the browser: the pending/unconfirmed UI
must not authorize handoff, and retry must preserve the organization, key,
and payload and show a historical receipt, not a second handoff. Later-phase
fulfillment and offline replay are not in this gate.
