# Independent Phase 5 smoke and sync verification

The target is the dedicated non-superuser-owned PostgreSQL 17.12 database
`carnival_verify_smoke` on `127.0.0.1:55453`. The approved app origin is
`http://localhost:4324`. No previous gate database or workspace `DB_URL`
is used by the harness.

## Before production handoff

```sh
bun --conditions=react-server tests/verification/phase5.ts --reset --handlers
```

This preflight uses actual exported App Router handlers over loopback with
real Better Auth and PostgreSQL. It does not read or build `.next`, and it
does not verify production routing, rendering, Chrome, or sync. `--reset`
drops app schemas only in the named disposable database. To provision only
the two initial owners without an HTTP listener, use
`bun tests/verification/smoke-fixture.ts --reset`.

## Production sequence

After `.next` and port `4324` are handed over:

```sh
export DB_URL='postgresql://carnival_test:local-carnival-test@127.0.0.1:55453/carnival_verify_smoke'
export BETTER_AUTH_URL='http://localhost:4324'
export BETTER_AUTH_SECRET='carnival-phase-five-verification-only-nonproduction-secret'
export NEXT_TELEMETRY_DISABLED=1
bun install --frozen-lockfile
bun run check
bun run test
bun run build
bun tests/verification/phase5.ts --reset
```

The live admin routes create the booths, menu, staff/assignments, and a
North `E2E` batch numbered 1–100 with 100 `created` audit entries. South
has its own `E2E-0001` sold for 90,000 cents as a scoping sentinel. In North
the smoke spends 500 on ring toss, 475 on tea, 1,250 on Lucky Wheel, and
700 on a later refunded sale. A deterministic PostgreSQL latch proves the
competing redemption uses a distinct backend while the first transition
is locked. The Lucky Wheel yields only `E2E-0005` from the chosen batch,
without cash or a second handoff on replay. The food order is delivered
and a separate ticket is voided with a 200-cent refund. Expected North:
four cash sales, one bonus, 2,925¢ gross, 200¢ refund, 2,725¢ net, one void,
three redeemed tickets, and 121 immutable ticket events. The production
runner checks scoped JSON and actual CSV/PDF; mobile Chrome also checks
the admin summary, downloads, and the void's audit reason.

## Offline cases (UI and response contracts pending)

`QUEUE` keeps offline changes outside the core reconciliation filter.
Fixture-generated paid rows come through the live seller endpoint; each
tenant's `QUEUE-0011` has a distinct private buyer. Test with real phone
Chrome, `BrowserContext.setOffline`, or Playwright intercepting only the
transport of a genuine production request:

1. Queue two paper intents, then reconnect and cold-reload the app with
   mutation transport briefly held (the shell need not be cached). Both
   intentions and keys must survive. Observe network attempts across two
   tabs, hold the first response while the second waits, and show FIFO and
   one send per intent. A newly applied queued sale still grants no physical
   handoff on replay.
2. Let a real sale commit and drop its browser response. Ensure no handoff
   permission on uncertainty. The retry uses the same key, org, actor,
   and payload; the stored receipt is historical and no duplicate sale or
   audit event exists.
3. Queue booth check-in for paid `QUEUE-0007`, void it with another live
   operator while offline, then reconnect. Keep and show the conflict until
   affirmative acknowledgment; the ticket must stay voided and unredeemed.
4. Expire only the recorded fixture session. Reject the queued old
   intention under the expired session, a different operator in the same
   org, and the same operator in the other org. Inspect persisted state
   before/after; a private read must not be served to the other scope.
5. Check 320/390 px station reflow, keyboard/focus status, and 44 px touch
   targets. Re-run prior production gates with their own databases when
   integration is complete; if a retry control moved, retain the original
   key/payload, no-handoff, and database assertions.
