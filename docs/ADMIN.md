# Phase 2: event administration

## Operator workflow and browser selectors

Use the [Phase 1 runbook](FOUNDATION.md#first-operator) to bootstrap the first
owner. Run the app against the approved environment, then:

1. `/sign-in`: the **Sign in** form has **Email** and **Password** fields and
   a **Sign in** button. Login errors use `role="alert"`.
2. `/organizations`: **Select an organization** lists memberships. Each event
   button has the accessible name `Select <organization name>`. The workspace
   header has **Switch organization** and **Sign out** controls.
3. `/operator`: **Operator workspace** displays the authorized role. Only an
   administrator sees **Open administration**. Non-admin roles have no
   operational screens in this phase.
4. `/admin`: the navigation is named **Administration**. Signed-out requests
   are redirected to `/sign-in`; users without an active organization go to
   `/organizations`; users without admin access go to `/operator` (or to
   organization selection if they have no active staff access there).

| Page | Controls |
| --- | --- |
| `/admin/booths` | **Create a booth** form, **Create booth** button. Open `Edit <booth name>` and **Save booth**; clear **Active** to deactivate. |
| `/admin/catalog` | **Create a catalog item** form, **Create item** button. Open `Edit <item name>` and **Save item**. |
| `/admin/staff` | **Add an existing account** and **Provision a new account** forms. Use **Email**, **Role**, **Assigned booth** and, for new identities only, **Full name** and **Initial password**. Open `Edit <staff name>` and **Save staff member**. |
| `/admin/batches` | **Create a ticket batch** form, **Seed batch** button. A batch card names the printed range; **Edit description** opens the description form. **Retire unsold tickets** opens a form with **Retirement reason** and **Confirm retirement**. |
| `/admin/audit` | **Filter report** form, **Serial or buyer** searchbox, **Sort by** and **Search**. Table caption: **Matching ticket events**. |
| `/admin/reconciliation` | Same filter controls. **Reconciliation totals** is a named definition list; **Matching tickets and recorded cash amounts** is the table caption. **Export CSV** and **Export PDF** download the currently applied filter/sort. |

Edit toggles are native `<summary>` elements. Forms use associated labels,
disable controls while a write is pending, and publish success with
`role="status"` and failures with `role="alert"`. On a network failure an
unchanged retry reuses the key from the pending submission. Auth and admin
mutations in the browser require JavaScript.

## Identity, roles, and deactivation

Sign-in, sign-out, and active organization selection use the foundation's
Better Auth client and unchanged auth allowlist. Every admin page read, API
read, and mutation independently checks the session, active organization,
membership, and operational profile on the server. Client navigation and an
org header do not grant access.

- **Add an existing account** attaches an eligible existing email/password
  identity to this event without changing its name, email, password, or
  memberships elsewhere. Existing memberships (including disabled profiles)
  must be managed by editing the staff row, not by re-adding the account.
- **Provision a new account** creates an identity through Better Auth, adds
  the org membership through Better Auth, and adds the staff profile and
  idempotency receipt in a single transaction. It rejects an existing email
  instead of changing its credentials. The UI sends the password to the
  protected JSON route rather than as a framework server-action argument.
  No invitations, email delivery, or password reset are exposed in Phase 2.
  Share initial passwords over a private channel; use HTTPS outside loopback.
- Roles live on Better Auth memberships. Plain `admin` can manage operational
  staff, but only an event `owner` can grant `admin` or edit another admin.
  Staff edits cannot target a current owner or the caller's own membership.
  Admin access is always event-wide. Booth assignment is optional and
  restricts non-admin access as defined by the foundation. A deactivated
  booth also blocks operation by staff assigned to it; use another active
  booth for a new assignment.
- Operational records are not deleted. Changing a catalog amount does not
  affect recorded sales. Catalog items referenced in event history cannot be
  moved to another booth; create another item if needed.
- Batches use the existing seeding service; prefixes and ranges are
  immutable even if nothing was issued. Retirement is irreversible: it
  conditionally changes only `available` tickets to `voided`, with a reason
  and one append-only `voided` event per affected ticket in the same
  transaction as the receipt. It neither refunds nor changes paid or prize
  tickets. A retired batch shows no available inventory rather than a
  separate batch status; retired serials cannot be reused.

## HTTP contract

Use the foundation Better Auth cookies. State-changing requests must supply
`Origin: <BETTER_AUTH_URL>` and `Content-Type: application/json`.
Admin mutations additionally require `Idempotency-Key` (8–128 URL-safe
characters per foundation). Supply `X-Carnival-Organization: <org UUID>`
when replaying or carrying intent across requests. The browser always binds
the intended org. An unchanged successful replay is `200` with
`replayed: true`; a new create is `201`; edits and retirement are `200`.
Mutation response shape is `{ data, replayed }`.

| Method and route | JSON body |
| --- | --- |
| `POST /api/auth/sign-in/email` | `{"email":"staff@example.test","password":"…"}` |
| `GET /api/auth/organization/list` | — |
| `POST /api/auth/organization/set-active` | `{"organizationId":"<uuid>"}` |
| `POST /api/auth/sign-out` | `{}` |
| `GET /api/admin/{booths,catalog,staff,batches}` | —; `{data:{orgId,rows,...}}`; catalog/staff also include `booths` for assignment choices |
| `POST /api/admin/booths` | `{"name":"Tea Counter","type":"food","hasPrizes":false,"active":true}` (`hasPrizes` defaults false, `active` true) |
| `PATCH /api/admin/booths/:id` | Any nonempty subset of the create fields; e.g. `{"active":false}` |
| `POST /api/admin/catalog` | `{"boothId":"<uuid>","name":"Tea","category":"drink","priceCents":475,"active":true}` (`active` defaults true) |
| `PATCH /api/admin/catalog/:id` | Any nonempty subset of the create fields |
| `POST /api/admin/staff` | `{"mode":"existing","email":"staff@example.test","role":"seller","boothId":null}` or `{"mode":"provision","email":"new@example.test","name":"New Staff","password":"<12–128 characters>","role":"seller","boothId":null}` |
| `PATCH /api/admin/staff/:id` | Any nonempty subset of `{"role":"booth_staff","boothId":"<uuid>","active":true}`; `boothId:null` unassigns; `:id` is the membership ID, not user ID |
| `POST /api/admin/batches` | `{"prefix":"A","startSerial":1,"endSerial":1000,"description":"Main inventory"}`; returns `data.batchId` as in Phase 1 |
| `PATCH /api/admin/batches/:id` | `{"description":"Updated note"}` or `{"description":null}`; printed fields are invalid |
| `POST /api/admin/batches/:id/retire` | `{"reason":"Unused printed stock"}`; returns `data.retiredCount` |
| `GET /api/admin/audit?q=…&sort=newest&page=1` | —; sorts `newest` (default) or `oldest`, ties by event ID; returns `{data:{totalRows,events,filter,orgId}}` |
| `GET /api/admin/reconciliation?q=…&sort=serial&page=1` | —; sorts `serial` (default), `serial-desc`, or `recent`; returns `{data:{totalRows,totals,tickets,filter,orgId,policy}}` |
| `GET /api/admin/reconciliation/export?format=csv&q=…&sort=serial&org=<uuid>` | —; `format=csv` or `pdf`; `org` optional mismatch guard; paginated UI state never truncates exports |

Booth types: `game`, `lucky_wheel`, `food`, `photo`, `other`. Catalog
categories: `drink`, `food`, `prize`, `game_entry`. Operational roles:
`admin`, `seller`, `booth_staff`, `prize_desk`, `kitchen`. No hard-delete
endpoints. Anonymous/forbidden API requests return `401`/`403`; a target
outside the org returns a scoped `404`. Key reuse with a different mutation
or an expected-org mismatch returns `409`. The Better Auth HTTP endpoints
retain their existing responses.

## Reporting policy

- Numeric queries match the exact serial across printed prefixes. Text
  queries match a literal, case-insensitive substring of the printed
  display code or buyer name; `%` and `_` are not wildcards.
- Counts and rows come from the same scoped PostgreSQL statement snapshot.
  The screen and both formats call that same reporting service. The screen
  shows 50 rows per page. Each export is independently live as of its
  request (changes after the screen rendered can affect the export).
  Requests over 10,000 matching ticket rows require a narrower filter.
- Cash sold means a ticket with recorded sale provenance that is not
  a prize ticket, including a zero-price sale and sales later voided.
  Gross is stored `cash_amount_cents`; recorded cash refunds reduce net.
  A void without a refund does not itself deduct cash. Prize tickets
  contribute to none of gross, refunds, or net. Voids include unsold
  inventory; redemption is counted if recorded even if later voided.
- UI/PDF amounts are displayed in currency units; CSV and JSON amounts use
  cents. JSON aggregate counts/amounts are strings to preserve precision;
  per-ticket amounts are integers or `null` for non-cash. Booth and item
  labels are their current names, never current prices. Audit time and ID
  come from the immutable event. `recent` reconciliation sorts on the
  latest recorded issue, redeem, or void time, then printed prefix/serial.
- CSV contains the column header, a `summary` record, and `ticket` records in
  the selected order. It quotes text and protects formula-leading cells with
  an apostrophe, including leads preceded by whitespace/control characters.
  Import the `code` column as text to preserve unprefixed leading zeroes in a
  spreadsheet. PDF uses built-in fonts, preserving unsupported code points
  as `\u{…}` escapes instead of losing them.

## Verification

Run application checks with `bun install --frozen-lockfile`, `bun run check`,
`bun run test`, and `bun run build`. For an isolated history fixture and
independent HTTP/browser gates, see
[Phase 2 verification](../tests/verification/ADMIN.md). Use locally
installed Chrome (Playwright is pinned as a dev dependency) and `pdftotext`
for a real PDF text assertion. Production Better Auth permits three
sign-in attempts per 10-second window per IP; serialize tests or respect
its `429` / `X-Retry-After` when running multiple loopback sign-ins. Do not
point fixture or mutation tests at Neon.
