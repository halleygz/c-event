# Phase 4 station API

Types are in `src/lib/station-contract.ts`. All responses are `no-store`.
Use Better Auth cookies and `X-Carnival-Organization` on reads/mutations;
it checks the intended org but cannot select one. Mutations require JSON,
the application `Origin` and an `Idempotency-Key` (8–128 URL-safe
characters). Responses are `{data}` or `{data,replayed}`. Repeat the
original key and normalized payload on retry. Replayed receipts never
authorize a second handoff. Never hand anything over on a pending or failed
request.

| Route | Input | Data / status when new |
| --- | --- | --- |
| `GET /api/booth/options` | — | `BoothOptions` (`boothId` is staff assignment or `null`) |
| `GET /api/booth/tickets` | `boothId`, `q`, `by=code\|buyer` | `BoothTickets` |
| `POST /api/booth/check-ins` | `{boothId,code}` | `BoothTicketReceipt`, 200 |
| `POST /api/booth/complete` | `{boothId,code}` | `BoothTicketReceipt`, 200 |
| `POST /api/booth/claims` | `{boothId,code,reward:{kind:"catalog",catalogItemId}}` or `{boothId,code,reward:{kind:"bonus",boothId}}` | `BoothClaimReceipt`, 201 |
| `GET /api/prize-desk/options` | — | `PrizeDeskOptions` (available batches) |
| `GET /api/prize-desk/claims` | `q`, `by=code\|buyer` | `PrizeClaims` |
| `POST /api/prize-desk/payouts` | `{code,batchId?}` | `PrizePayoutReceipt`, 200 |
| `GET /api/kitchen/orders` | optional `code` and/or `boothId` | `KitchenOrders` |
| `POST /api/kitchen/transitions` | `{orderId,expectedStatus,nextStatus}` | `KitchenTransitionReceipt`, 200 |

Successful replays are 200. Booth reads and actions require `booth_staff`
or admin; prize desk requires `prize_desk` or admin; kitchen requires
`kitchen` or admin. An assignment scopes station staff to their active
booth. Booth station requires an explicit non-food source selection.
Prize desk assignment scopes the **winning source** booth. Kitchen
assignment scopes the **order destination**. Admins are unassigned for
scope purposes. Booth reward options are event-wide choices for cross-booth
fulfillment; they contain neither sales nor other stations' guest records.

Code lookup is exact after Seller normalization (default `by=code`);
there is no prefix fallback. Buyer search is a case-insensitive literal
substring with at most 50 rows (`hasMore` means narrow the search). Buyer
search never includes wrong-booth records. Kitchen queue returns up to 200
oldest open orders (`hasMore` indicates additional orders); exact `code`
also finds completed orders. No station responses include cash amounts.

## Transitions and handoff

- A non-food station accepts only `sold`. At a prize-enabled source
  check-in moves to `in_use`; otherwise check-in marks `redeemed`.
  `/complete` finishes `in_use` play without a reward. Claim issuance also
  finalizes `in_use` play and creates exactly one `pending` claim. It
  requires a prize-enabled source and an active eligible reward. Options
  are physical `prize`, a `food` or `drink` item at a food booth, or a
  non-food bonus destination. A bonus can go to the same non-food booth.
- The prize desk pays only `pending` claims. Omit `batchId` for physical
  and food rewards. Bonus requires `batchId`; the prize desk allocates
  from that batch only, using `FOR UPDATE SKIP LOCKED`. Hand out **only
  `bonusCode`** on a new confirmed bonus payout. It has prize provenance,
  a parent link and no cash proceeds. The bonus destination must still
  be active/non-food, because payout creates a new ticket assignment.
  Existing catalog rewards can be honored after catalog/booth edits.
- An issued food claim creates exactly one queued order. Kitchen may
  prepare it (`queued` → `preparing` → `ready`) before authorization.
  A food payout only changes claim state: **the prize desk never gives
  food**. Only `ready` → `delivered` in kitchen authorizes the handoff,
  with a non-voided winning source and a `redeemed` food claim. For a direct
  order the ticket must be `sold`; delivery also redeems that ticket.
  Kitchen may cancel an open order; a pending voucher claim is then
  cancelled in the same transaction, but issued/authorized history remains.
  Closed orders cannot move again. Cancelling a direct kitchen order does
  not itself refund or void the sale. `handoffAuthorized` on a queue card
  is a display hint about ticket/claim eligibility, never permission to
  bypass `ready` or the server-confirmed delivery transition.
- A successful payout replay returns a historical receipt only if still
  relevant; a subsequently voided source, no-longer-usable issued bonus
  or closed voucher order returns `PAYOUT_NO_LONGER_ACTIONABLE`.

## Errors

Errors use `{error:{code,message,details?}}`. Inherits Foundation and
Seller transport/session/idempotency errors (`RETRY_LATER` is 503).
Wrong-organization targets are not found; `WRONG_BOOTH` (409) contains
only `{boothId,boothName}` within the event. Station validation includes
the following:

| HTTP | Codes |
| --- | --- |
| 400 | `INVALID_INPUT`, `INVALID_KITCHEN_TRANSITION` |
| 403 | `INACTIVE_BOOTH` for new booth work / inactive staff assignment |
| 404 | `TICKET_NOT_FOUND`, `BOOTH_NOT_FOUND`, `CLAIM_NOT_FOUND`, `CATALOG_ITEM_NOT_FOUND`, `BATCH_NOT_FOUND`, `ORDER_NOT_FOUND` |
| 409 | `BOOTH_NOT_PLAYABLE`, `BOOTH_NOT_PRIZE_ENABLED`, `REWARD_NOT_AVAILABLE`, `BONUS_BATCH_REQUIRED`, `BATCH_NOT_APPLICABLE`, `BATCH_BUSY`, `BATCH_EXHAUSTED` (last two give `{batchId}`) |
| 409 | `TICKET_NOT_SOLD`, `TICKET_NOT_IN_USE`, `TICKET_VOIDED` give `{code,status,actorName?,at?}` for prior authorized action when recorded |
| 409 | `CLAIM_ALREADY_ISSUED`, `CLAIM_NOT_PENDING` give `{code,claimId,status,actorName?,at?}` |
| 409 | `ORDER_STATUS_CHANGED` gives `{orderId,status,actorName?,at?}`. `VOUCHER_NOT_AUTHORIZED` / `KITCHEN_ORDER_CANCELLED` block handoff or authorization, respectively. |
| 409 | `PAYOUT_NO_LONGER_ACTIONABLE`, `DEPENDENT_FULFILLMENT_BLOCKED`: ask a supervisor; no handoff. |

## Write order and voids

Existing constraints suffice; no schema changes. Lock the ticket's
ancestry from root to target (immutable parent links), then the target
claim, then its order, before mutating or descending to an issued bonus.
Idempotency reservation precedes business locks. Scope checks before
reservation expose only authorized identity, not transition facts.
Seller void remains narrow; admin can void progressed tickets and close
outstanding fulfillment atomically without deleting completed history.
See [Seller](SELLER_ENGINE.md) for refund and cascade policy.

Catalog reward identity and food routing are established at issuance:
changing an item later cannot turn an existing food voucher into a
physical payout. An inactive assigned staff booth blocks that actor
through foundation authorization; authorized event-wide staff can still
honor existing issued rewards and open orders. New gameplay, issuance,
or bonus assignment must use the active destination rules above.
