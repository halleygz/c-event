# Phase 3 seller server contract

All routes require a Better Auth session for an active seller or admin in
the active organization. Admins and unassigned sellers are event-wide;
assigned sellers only operate their active booth, plus unassigned ticket
inventory. The organization header is a mismatch guard, never a selector.
Clients should send `X-Carnival-Organization: <org UUID>` on reads and
mutations and must preserve it across replay. All responses are `no-store`.

| Method and path | Request | Success |
| --- | --- | --- |
| `GET /api/seller/options` | — | `200 {data: SellerOptions}`: `orgId`, `batches`, `booths`, `catalogItems` |
| `GET /api/seller/tickets?by=code&q=A-0001` | Exact code (`by=code` is the default) | `200 {data: SellerTickets}`: `orgId`, `tickets` (one row), `hasMore: false`; `404` if not found |
| `GET /api/seller/tickets?by=buyer&q=Ali` | Literal case-insensitive substring of buyer name | `200 {data: SellerTickets}`: `orgId`, `tickets` (0–50 rows in serial/prefix order), `hasMore` |
| `POST /api/seller/sales` | `{mode:"exact",code,buyerName,boothId,catalogItemId?,cashAmountCents?}` or `{mode:"next",batchId,buyerName,boothId,catalogItemId?,cashAmountCents?}` | `201 {data: SellerSaleReceipt,replayed:false}`; replay `200` |
| `POST /api/seller/voids` | `{code,reason,refundAmountCents?}` | `200 {data: SellerVoidReceipt,replayed:false}`; replay `200` |

The canonical wire types (fields, nullability, statuses) are exported from
`src/lib/seller-contract.ts`. `SellerSaleReceipt.code` is the **confirmed
physical code** from PostgreSQL. `cashAmountCents` is the recorded cash
snapshot, and `kitchenOrderId` is the direct order ID for food/drink or
`null`. Void receipts include prior status, original cash snapshot, recorded
refund and `cancelledKitchenOrderId` (or `null`).
New Phase 4 receipts additionally include `cancelledClaimIds`,
`cancelledKitchenOrderIds`, and `voidedBonusCodes` arrays; Phase 3 receipts
replayed verbatim may lack these fields. `cancelledKitchenOrderId` still
describes only the direct order on the requested ticket, if cancelled.

- `options` lists active, scoped booths and active catalog items sellable
  there (`food` or `drink` at food booths, `game_entry` elsewhere); prize
  catalog items are never offered. Batches with available stock are shared
  event inventory, sorted newest first. Counts are indicative only.
- Codes trim outer whitespace, uppercase the ASCII prefix, and normalize
  serial leading zeroes (`a-1` → `A-0001`). A bare serial only matches a
  prefixless printed code. No cross-prefix search or substitutions.
- `buyerName` is a nonempty trimmed name (up to 160 characters). Food
  booths require an active, matching food/drink catalog item; one ticket
  makes exactly one queued order of quantity 1. A catalog selection uses
  the server price; omit `cashAmountCents`. With no catalog selection at
  a non-food booth, submit an explicit integer `cashAmountCents` (zero
  allowed). There is no cash amount default for sales.
- Sellers can void `available` or mistakenly `sold` tickets, including
  cash sales made by a different authorized seller, but not prize-linked
  tickets. Admins can also void `in_use`, `redeemed`, and prize-linked
  tickets. Use a nonempty reason (up to 500 characters). Refund defaults
  to zero; a positive refund requires a cash sale and cannot exceed its
  recorded amount. Voiding does not itself return money. Sale and
  redemption facts remain intact.
- A void cancels open direct/voucher orders and pending claims in the
  same transaction. Admin void also cascades to issued bonus descendants:
  `sold` and `in_use` descendants become voided with zero refund;
  completed play, redeemed claims, and delivered/cancelled orders are not
  rewritten. Remaining open fulfillment of a completed descendant is
  still cancelled. Any ancestry depth/cycle violation or oversized legacy
  cascade returns `DEPENDENT_FULFILLMENT_BLOCKED` without changing records.
- Mutations require matching `Origin`, JSON `Content-Type` and an
  `Idempotency-Key` of 8–128 URL-safe characters. An identical normalized
  request with the original key returns the stored receipt (`replayed:
  true`) without repeating side effects, after re-authorizing current
  org/role/booth scope. Replay is historical; do not hand out a second
  ticket based on a replay. Failures do not consume the key. A network
  failure or pending offline action is not a confirmed sale.

## Errors

Errors use `{error:{code,message,details?}}`. Do not infer success or switch
batches after an error.

| Status | Codes and details |
| --- | --- |
| `400` | `INVALID_INPUT` (including an invalid code/amount or mixed catalog/manual pricing), `INVALID_IDEMPOTENCY_KEY` |
| `401` / `403` | `UNAUTHENTICATED`, `FORBIDDEN`, `NO_ACTIVE_ORGANIZATION`, `INVALID_ORIGIN`, `INACTIVE_BOOTH` (new sale or inactive staff booth) |
| `404` | `TICKET_NOT_FOUND`, `BOOTH_NOT_FOUND`, `BATCH_NOT_FOUND`, `CATALOG_ITEM_NOT_FOUND`. An item not at the selected booth is not found. |
| `409` | `WRONG_BOOTH` with only `{boothId,boothName}` for the same event. Buyer searches omit out-of-scope tickets entirely. |
| `409` | `BATCH_BUSY` / `BATCH_EXHAUSTED` with `{batchId}`. Retry busy with the same payload and key; exhaustion means no available ticket in that batch at the time of the check. |
| `409` | `TICKET_NOT_AVAILABLE`, `TICKET_NOT_VOIDABLE`, `TICKET_ALREADY_VOIDED` with `{code,status,actorName?,at?}`. Actor/time describe the authorized prior sale, redemption, or void where stored. |
| `409` | `PRIZE_LINKED_TICKET` with `{code,status}`; contact an administrator rather than reopening fulfillment. |
| `409` | `DEPENDENT_FULFILLMENT_BLOCKED` for inconsistent or excessively deep/wide prize linkage. No void or fulfillment changes are committed. |
| `409` | `INACTIVE_CATALOG_ITEM`, `CATALOG_ITEM_NOT_SELLABLE`, `FOOD_ITEM_REQUIRED`, `INVALID_REFUND`, `IDEMPOTENCY_KEY_REUSED`, `ACTIVE_ORGANIZATION_CHANGED` |
| `503` | `RETRY_LATER`: retry with the same payload and key. |

## Transaction protocol

Authorization and receipt reservation use the Phase 1 helpers. No sale
ticket is locked during the pre-receipt scope check. A new next sale locks
the lowest currently lockable available serial in the selected batch
using `FOR UPDATE SKIP LOCKED`. If it finds none, an ordinary existence
check takes a fresh `READ COMMITTED` snapshot: an available row still
visible means contention (including an uncommitted transition), not
exhaustion. An exact sale locks only the named row and checks its state.
Sale, assignment, and kitchen creation each append audit events. Sales
and voids never delete records.

Voids and [station transitions](STATION_ENGINE.md) lock ticket ancestry
root-to-target, then the claim, then the order; cascades descend only
after the parent is locked. Void events (including any dependent
cancellations) and their receipt are part of the same transaction.
