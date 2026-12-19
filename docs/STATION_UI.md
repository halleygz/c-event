# Phase 4 station screens

Sign in, select the event, and use **Open booth check-in**, **Open prize
desk**, or **Open kitchen board** on `/operator`. Admins can open all
stations. Each other role sees only its station link; every API independently
authorizes event, role, and booth.

## Booth `/booth`

- **Your booth** is fixed for assigned staff; unassigned staff and admins
  explicitly select a playable booth.
- **Search by** → **Printed code** or **Buyer name**, then **Find**.
  **Printed ticket code** accepts prefixes; the expandable **Number pad**
  appends digits and provides **Clear ticket code** and
  **Delete last character**. For a prefixed ticket, type the prefix first.
- Results are articles named `Ticket <code>`. Status labels distinguish
  available/unsold, valid/sold, in use, already redeemed, and voided.
  Wrong-booth feedback gives only the authorized destination. Ambiguous
  printed matches must not be acted on. Prior operator/time is shown when
  supplied.
- **Check in \<code\>** accepts a valid ticket only after confirmation.
  For in-use play, **Issue claim for \<code\>** opens the **Reward** selector
  and **Confirm prize claim**. Alternatively **Complete without prize**
  finishes play. Claim issuance is not a physical handoff.

## Prize desk `/prize-desk`

- **Search by**, **Printed ticket code** or **Buyer name**, and **Find**
  locate winning-ticket claims. Results are articles named `Claim <code>`.
  Pending, redeemed, cancelled and voided states are labeled; issuer and
  last operator/time are shown.
- **Confirm prize payout** confirms a physical prize or bonus. A bonus
  requires an explicit **Printed batch for \<code\>** choice; use
  **Refresh batches** if inventory changes. Only a fresh, confirmed bonus
  receipt authorizes handing out the exact `bonusCode` it displays.
- **Authorize food voucher** authorizes the kitchen; prize-desk staff must
  never hand over food.

## Kitchen `/kitchen`

- **Queued**, **Preparing**, and **Ready** columns refresh automatically
  every five seconds; errors back off to at most 60 seconds. During a read
  error the displayed board is marked stale and actions are disabled.
  **Refresh now** requests a fresh view. The **Printed ticket code
  (optional)** field and **Find** show matching open or completed orders;
  **Show all open orders** returns to the board.
- Each `Order <code>` has **Start preparing \<code\>**, **Mark ready
  \<code\>**, or **Confirm delivery \<code\>**, according to its current
  stage. Voucher delivery remains disabled until prize-desk authorization.
  **Cancel order \<code\>** opens a confirmation dialog; cancellation of a
  pending food voucher also cancels the claim.
- Only a fresh **Kitchen action confirmed** delivery permits handoff of the
  specific displayed order. Preparation and ready states do not.

## All stations

Inputs and actions are disabled while a mutation is pending or unconfirmed.
**Retry same request** reuses its original key, payload, and organization.
An unconfirmed outcome never authorizes accepting or handing anything over.
A confirmed busy batch is a no-write result: retry with the same key, or
change the batch to start a new intent. Definitive conflicts require a fresh
lookup or reconciliation; authorization/scope failures after a lost response
remain unconfirmed because they can hide the original receipt.
A replay is a historical receipt, explicitly not permission to repeat a
handoff. Retry keys are retained only while the page remains open; there is
no offline queue in this phase. An error on a previous attempt requires a
fresh lookup or board refresh before another action. See
[the station server contract](STATION_ENGINE.md) for complete route details.

Admins can also use `/seller` → **Lookup / void** to void progressed or
prize-linked tickets. The reason-required dialog warns about cancellation of
open claims/orders and unused bonus descendants; the receipt lists affected
counts and bonus codes. Sellers retain the narrower Phase 3 access.

## Phone Chrome verification

The production build was checked with Chrome 159, Playwright's Pixel 7 touch
profile, and 320px and 390px viewports against a **disposable local** database
and port 4319. No supplied Neon data was used. The checks used real sign-in,
organization selection, station pages, and APIs. The fixture was made with
the authenticated admin and seller APIs (booths, catalog, staff, batches, and
sales); it is not a production-data migration.

Commands (set `CARNIVAL_STATION_TEST_DB_URL` to the explicitly allocated
local disposable database, not `.env`'s production URL):

```sh
export DB_URL="$CARNIVAL_STATION_TEST_DB_URL"
export BETTER_AUTH_URL=http://127.0.0.1:4319
export BETTER_AUTH_SECRET=carnival-phase-four-ui-local-only-secret-4319
NEXT_TELEMETRY_DISABLED=1 bun run build
NEXT_TELEMETRY_DISABLED=1 bun run start --hostname 127.0.0.1 --port 4319
bun x eslint src/components/station src/app/{booth,prize-desk,kitchen,seller} src/app/operator/page.tsx
bun x tsc --noEmit --incremental false
```

The browser was driven with transient `bun run -` scripts using
`chromium.launch({channel: "chrome"})`, `devices["Pixel 7"]`, and the
documented role/name selectors above; those exploratory scripts are not
checked-in regression tests. Real clicks covered booth check-in and claims,
no-win completion, physical and bonus payout, food authorization, direct and
voucher delivery, an unauthorized voucher, admin progressed void/cascade,
seller role restriction, wrong-booth privacy, auto-refresh, actor/time, and
keyboard focus/Tab/Escape. Each viewport had no horizontal overflow and
visible station targets measured at least 44px.

Lost-response tests committed actual prize and kitchen writes, dropped the
first response, and retried the same key/body/org; historical replay never
gave a second handoff instruction. Two rapid, different-target activations
sent one first request and preserved the accepted target on retry. Busy →
exhausted and network → forbidden → exhausted used **intercepted synthetic
responses**, not a DB-lock race; engine races were verified separately.
Phone emulation is not a physical-device or assistive-technology test.
Evidence screenshots: `/tmp/opencode/station-booth-390.png`,
`/tmp/opencode/station-prize-390-bonus.png`, and
`/tmp/opencode/station-kitchen-390.png`.
