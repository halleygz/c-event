# Phase 5: operational sync

Every station write (seller sale and void, booth check-in, complete and
claim, prize payout, kitchen transition) is persisted locally with a
client-generated `Idempotency-Key` **before** it is sent, then replayed in
order by one runner per browser profile. Admin setup, sign-in and cold page
loads still need the network. Station reads are never persisted.

## Selectors and labels

| Selector | Behavior |
| --- | --- |
| Region **Operational sync** | Shown on the seller, booth, prize desk, kitchen, operator and admin workspaces. |
| `data-testid="sync-connectivity"` | Exactly one of `Checking connection`, `Online`, `Offline`, `Connection interrupted`, `Session expired`, `Active operator or event changed`, `Staff access unavailable`. |
| `data-testid="sync-pending"` | `Pending Sync (N)` counts this operator/event's unsent intents across tabs. Shows `Pending Sync (paused)` while the session or scope is unverified; conflicts are not counted. |
| `Sync Conflicts (N)` | A `<details>` summary when N > 0, otherwise a badge `Sync Conflicts (0)`. Each entry is an `article` named by its summary (for example `Check in ticket QUEUE-0037`) and shows the server message, `(CODE, HTTP status)`, request key, and, when supplied, **Printed ticket**, **Server status**, **Recorded by**, **Recorded at**. |
| **Acknowledge conflict** | Removes only the head conflict after a live scope check. It never resubmits or changes the server. Then shows `Conflict acknowledged. No server record was changed.` |
| **Retry same sale** / **Retry same void** (seller), **Retry same request** (booth, prize desk, kitchen) | Shown with `Outcome unconfirmed`. Resends the stored key and body; while offline it sends nothing. |
| **Leave action queued** | Detaches the screen from an unconfirmed intent; the intent stays queued and replays automatically. |
| `Action no longer pending` | The tab's intent was settled in the background (by another tab or the reconnect runner). This is never a handoff. |
| Sign-in prompt **Sign in to resume** / **Open the active workspace** | Shown when sync is paused; the station content is hidden. |

Handoff text appears only on a fresh, first-try, in-tab, visible confirmation: `Sale confirmed` / `Hand out only the printed ticket marked …`, `Void confirmed`, `Action confirmed` / `Check-in confirmed. Accept only this ticket.`, `Payout confirmed`, `Kitchen action confirmed` / `Hand over the confirmed order…`. A replay shows `Sale already recorded`, `Void already recorded`, `Action already recorded`, `Payout already recorded`, or the "Delayed … recorded" variants, all without handoff. Retries and reconnect replays never present handoff.

## Persisted state

IndexedDB database `carnival-operational-sync`, object store `queues`. Each
record key is `carnival:operational-sync:v1:["<userId>","<orgId>"]` and its
value is the ordered array of entries:

- pending: `{ state: "pending", key, path, at, summary, body, tries, nextAt, retryAfter }`.
  `body` is the exact JSON string sent on every attempt.
- conflict: `{ state: "conflict", key, path, at, summary, cause: { status, code, message, details? } }`.
  The body (buyer name, void reason) is dropped.

Confirmed entries are deleted, and an empty queue removes its record. Readwrite transactions serialize enqueue, replay
and acknowledgment across tabs. `localStorage` holds only the
`carnival:account-change:v1` invalidation nonce. Sending holds the Web Lock
`carnival:operational-sync:runner:v1`, so only one request is in flight per
browser profile. An identical unresolved intent (same path and body)
submitted from another tab joins the existing key.

## Server contracts

- `GET /api/sync/context` returns `{ data: { userId, orgId } }` for the
  verified session and active organization (`Cache-Control: no-store`), 401
  `UNAUTHENTICATED`, or 403 `NO_ACTIVE_ORGANIZATION`/`FORBIDDEN`.
- Station POSTs carry `Idempotency-Key`, `X-Carnival-Operator` and
  `X-Carnival-Organization`. A missing or invalid key returns 400
  `INVALID_IDEMPOTENCY_KEY`. If the session user or active organization no longer matches, the server returns 409
  `ACTIVE_OPERATOR_CHANGED` or `ACTIVE_ORGANIZATION_CHANGED` before any receipt or side effect. Reusing a key with a different
  payload returns 409 `IDEMPOTENCY_KEY_REUSED`. A repeated key returns the stored receipt with
  `replayed: true` (HTTP 200).
- Classification in the runner: network failure, 5xx, 408, 429 and
  `BATCH_BUSY` are retried with the same key. Backoff is 5 s doubling to 60 s, skipped on the
  browser `online` event, while `Retry-After` is always honored. 401 or a session/scope
  error pauses sync. Other 4xx responses (for example 409 `TICKET_VOIDED` with
  `details.actorName`/`details.at`) become conflicts. Ordering then stops behind a conflict until it is
  acknowledged.
- Before every send and acknowledgment, the runner rechecks
  `/api/sync/context`. Pending work is never moved to another operator or
  event; it resumes only when the same operator and event are active again.

## Self-verification

`bun tests/sync/offline-browser.ts` (carnival-sync scratch; requires
`next start -p 4322` built with `DB_URL` pointing to `carnival_sync_local`,
`BETTER_AUTH_URL=http://localhost:4322` and a non-production secret). It
resets that database only and checks the server contracts above, lost
response replay, reconnect auto-replay, offline queue across two tabs with a
held transport and cold reload (FIFO, one send per key), rapid and
cross-tab duplicate taps, void-while-offline conflict, expired session,
operator switch, organization switch, and offline kitchen/void replay.
