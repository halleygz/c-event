# Phase 3: ticket seller

Sign in at `/sign-in`, select an event at `/organizations`, and select
**Open ticket seller** on `/operator`. `/seller` is available to active
sellers and admins only. A seller assigned to a booth sees only that
booth's sale options; other booths' tickets cannot be searched by buyer.

## Sell from printed stock

1. Choose **Next available** and select the **Printed batch** you have at
   the station, or choose **Exact ticket**, enter the **Printed ticket code**,
   and select **Check ticket**. Use the prefix if present. An available
   lookup is not a reservation.
2. Enter the **Buyer name** and choose the **Destination booth**. Select a
   priced **Food or drink item** for food sales. At other booths, use a
   **Catalog item (optional)** at its server price or enter the explicit
   **Cash amount** (for example `4.50`). **Refresh options** reloads
   active booths, catalog items, and batches.
3. Select **Assign next available** or **Confirm exact sale**. Only the
   **Sale confirmed** receipt from a new, non-replayed sale instructs the
   operator to hand out the exact printed code shown. A new food sale
   indicates when a kitchen order was recorded. **Start another sale**
   clears the buyer and any exact code/manual cash amount.

A historical **Sale already recorded** receipt shows the original code
but expressly does not authorize another handoff. If delivery is uncertain,
verify the ticket and reconcile with a supervisor. **Outcome unconfirmed**
never authorizes a handoff. Select **Retry same sale** while the station is
open; it reuses the original key, payload, and organization. A busy batch
also offers a same-key retry without silently switching batches. Phase 3
does not queue requests or persist buyer details on the device.

## Look up a dispute or void a ticket

| Accessible selector | Use |
| --- | --- |
| **Lookup / void** button | Opens the dispute panel. |
| **Search by** group → **Printed code** / **Buyer name** | Selects exact printed lookup or a buyer-name search. |
| **Printed ticket code** / **Buyer name** searchbox, **Find tickets** button | Returns **Matching tickets**. Each result is an article named `Ticket <code>`. |
| **Void ticket \<code\>** button | Opens the native **Void ticket \<code\>?** modal for an eligible ticket. |
| **Reason (required)**, **Cash refund (optional)** | Blank/whitespace reasons cannot be submitted. Refund input is offered only for positive cash sales; blank means no refund. |
| **Cancel**, **Confirm void** | Cancel or Escape returns focus to the trigger. Confirm sends the void. While pending or unconfirmed, dismissing the dialog is blocked. |
| **Retry same void** | Retries the unchanged void with the same key. A void receipt records the refund; the app does not transfer money. Do not issue a second refund on replay. |

For browser automation, scope controls to the **New sale** or **Find a
ticket** region, or use the visible role (sale buyer **textbox** vs. lookup
buyer **searchbox**). The inactive panel keeps draft input but is hidden
from keyboard navigation and assistive technology.

Status labels distinguish **Available (unsold)**, **Sold**, **In use**,
**Already redeemed**, **Voided**, **Ticket not found**, **Wrong booth**, and
ambiguous printed matches. When an authorized conflict includes the prior
operator and timestamp, they appear with the conflict. Wrong-booth feedback
shows only the destination's name, not its buyer or transaction.

See [the seller server contract](SELLER_ENGINE.md) for request and response
shapes. Search and mutations use the server-verified event; all requests
include `X-Carnival-Organization`, and every mutation includes
`Idempotency-Key`. No inventory or ticket status is updated locally before
the server confirms it.

## Browser verification

Verified with production Next.js and Chrome 159 using a touch-enabled phone
profile at 320px and 390px. The station fit the viewport and visible controls
met the 44px minimum. The run covered real email sign-in and organization
selection; exact cash sale and batch food sale; a rapid double activation;
loss of an already-committed response followed by the same key, payload, and
organization receiving a historical replay; buyer lookup; modal focus and
keyboard cancellation; a reason-required void with a recorded refund and
kitchen cancellation; a scoped wrong-booth lookup without buyer details; and
refreshing an exhausted batch without substituting the only remaining batch.
