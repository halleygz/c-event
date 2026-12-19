# Phase 5: operational sync

Browser automation and operator selectors:

| Selector | Behavior |
| --- | --- |
| Region **Operational sync** | Shown on the seller, booth, prize, kitchen, operator and admin workspaces. |
| `data-testid="sync-connectivity"` | Connection and session/scope state. |
| `data-testid="sync-pending"` | **Pending Sync (N)**; conflicts are counted separately. |
| **Sync Conflicts (N)** | Opens the reconciliation view; review the server cause before **Acknowledge conflict**. |
| **Retry same sale**, **Retry same void**, **Retry same request** | Preserve the original queued intent. Reconnect also retries automatically. |

`GET /api/sync/context` returns only the currently authorized `userId` and
`orgId` with `Cache-Control: no-store`. The intent POSTs use the existing
station routes and receipt contracts, adding `X-Carnival-Operator` alongside
`X-Carnival-Organization` and `Idempotency-Key`. A mismatch is a scope
pause, not permission to move an intent to a different operator or event.

The queue is specific to this browser profile, origin, operator and event.
Keep an already opened station when the network goes down; a cold load or
new lookup still needs a connection. Station reads are never persisted.
No recovered or delayed action, including one that first applies on
reconnect, authorizes accepting a ticket or handing anything over.
