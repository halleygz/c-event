# MASTER PROMPT: Event Ticket, Booth & Prize-Redemption Operations App

## 1. Project Context & Objective
You are a senior full-stack engineer building a **mobile first, low-latency, offline-tolerant web application** for managing live event operations. At the event, guests buy physical, pre-numbered tickets (tickets will from 0001–1000) to play games at various booths (including prize games like a Lucky Wheel or physical prize), buy food/drinks, and redeem prizes or cross-booth vouchers.

Your top priorities are:
1. **Correctness & fraud prevention:** Never allow the same physical ticket number to be sold twice, used after being voided, or redeemed twice for a prize or food item.
2. **Speed & simplicity:** Volunteers are working fast on phones in a noisy crowd; booth screens must be dead simple with clear color-coded statuses.
3. **Full auditability:** Maintain an immutable digital trail so lost or disputed physical tickets can be verified instantly.
4. **Resilience:** Gracefully handle dropped cell service and concurrent taps from multiple volunteers.

---

## 2. Core Data Model & Working Logic

### Core Lifecycle Flow
1. **Batch Preparation (Admin):** An admin creates a physical ticket batch (e.g., Series A, serial numbers 1 to 1000). The system pre-generates all ticket records in an `available` state so uniqueness and lookup are instant.
2. **Ticket Sale (Seller):** A guest buys a physical ticket. The seller either searches for the specific serial number or taps "Assign Next Available." The seller enters the buyer's name, selects the destination booth (e.g., Ring Toss, Lucky Wheel, Photo, Food/Kitchen) and optional item (e.g., Tea, Coffee, Macchiato), and marks the ticket `sold`.
3. **Booth Play / Check-In (Booth Staff):** The guest hands the physical ticket to the booth volunteer. The volunteer verifies the ticket number is valid (`sold`) and matches their booth, then marks it `in_use` (or `redeemed` immediately if the booth has no separate prize desk).
4. **Prize Winning & Cross-Booth Vouchers (Game / Lucky Wheel):** If a guest wins a prize at a prize-enabled booth:
   - The system creates a **Prize Claim** linked to the winning ticket.
   - A prize can be either a **physical item** (e.g., plush, popcorn, food/drink voucher) OR a **bonus ticket** to another game/booth.
   - If the prize is a bonus ticket, the new ticket is flagged as a **prize ticket** (`is_prize_ticket = true`) and linked back to the `parent_ticket_id` so end-of-night cash reconciliation never counts free prize tickets as cash sales.
5. **Prize Redemption (Prize Desk):** When the guest arrives at the Prize Desk, staff look up the ticket number. If the claim is `pending`, staff hand over the prize and mark the claim `redeemed`. If it was already redeemed, cancelled, or never issued, the UI immediately blocks it and shows when/by whom it was already handled.
6. **Kitchen & Refreshments Queue (Kitchen):** Whenever a food/drink ticket is sold or a food prize voucher is issued, an order appears in the Kitchen queue showing the ticket number, buyer name, item (e.g., tea, coffee, macchiato), quantity, and status (`queued` → `preparing` → `ready` → `delivered`).
7. **Voids & Disputes (Seller / Admin):** If a ticket is lost, refunded, or printed incorrectly, it is marked `voided` (never deleted). Voided tickets immediately become unusable everywhere.

---

## 3. Database Schema (Conceptual — No Code)

Design a relational database (PostgreSQL recommended) with the following 8 entities and strict integrity rules:

* **Users**
  * Fields: Unique ID, full name, email/login identifier, role (`admin`, `seller`, `prize_desk`, `booth_staff`, `kitchen`), optional assigned booth reference (locks staff to one booth), active flag, created timestamp.
* **Booths**
  * Fields: Unique ID, unique name (e.g., "Lucky Wheel", "Main Kitchen", "Photo Booth"), type (`game`, `lucky_wheel`, `food`, `photo`, `other`), has-prizes flag, active flag, created timestamp.
* **Catalog Items (Menu & Prizes)**
  * Fields: Unique ID, linked booth reference, item name (e.g., "Macchiato", "Tea", "Popcorn"), category (`drink`, `food`, `prize`, `game_entry`), price (in smallest currency unit, non-negative), active flag, created timestamp.
  * Purpose: Powers both the seller's food/drink selection and the prize desk's reward options.
* **Ticket Batches**
  * Fields: Unique ID, series prefix (e.g., "A"), start serial number, end serial number, description, created-by user reference, created timestamp.
  * Rule: The combination of prefix, start serial, and end serial must be unique. Start serial must be positive and less than or equal to end serial.
* **Tickets**
  * Fields: Unique ID, linked batch reference, integer serial number, formatted display code (zero-padded, e.g., "0001"), status (`available`, `sold`, `in_use`, `redeemed`, `voided`), buyer name, assigned booth reference, optional catalog item reference, optional parent ticket reference (for bonus/prize tickets), is-prize-ticket boolean flag, sold-by user & timestamp, redeemed-by user & timestamp, updated timestamp.
  * Rules: The combination of batch reference and serial number must be strictly unique. Index on status, batch + serial, and booth + status for instant lookup.
* **Prize Claims**
  * Fields: Unique ID, winning ticket reference, source booth reference, optional reward catalog item reference, optional reward bonus ticket reference, status (`pending`, `redeemed`, `cancelled`), issued-by user & timestamp, redeemed-by user & timestamp.
  * Rule: Enforce uniqueness on the winning ticket reference so a single winning ticket can never generate two active prize claims.
* **Kitchen Orders**
  * Fields: Unique ID, linked ticket reference, buyer name, catalog item reference, quantity (positive integer), status (`queued`, `preparing`, `ready`, `delivered`, `cancelled`), optional notes, created timestamp, completed timestamp.
  * Rule: Index on status and created timestamp for fast real-time queue sorting.
* **Ticket Events (Immutable Audit Log)**
  * Fields: Auto-incrementing event ID, linked ticket reference, event type (`created`, `sold`, `booth_assigned`, `prize_issued`, `kitchen_ordered`, `redeemed`, `voided`, `note`), actor user reference, booth reference, flexible metadata (JSON/key-value for before/after values and notes), created timestamp.
  * Rule: Append-only. Never update or delete rows in this table.

---

## 4. Roles, Authentication & Authorization

Use scoped operational accounts (email/password or quick PIN login for volunteers) with strict role-based access control enforced on both the backend/database layer and the UI. Use Better-Auth and it's organization features for authentication:

* **Admin:** Full access to everything. Manages booths, food/drink categories, catalog items, ticket batches, user accounts, voids/overrides, audit log inspection, and end-of-night CSV/PDF reconciliation exports. Can add/edit booths and prizes mid-event without code changes.
* **Ticket Seller:** Can view `available` tickets, assign/sell tickets (with buyer name, booth, and optional item), trigger kitchen orders for food/drink sales, and request/perform voids on unsold or mistakenly sold tickets. Cannot mark game prizes as redeemed.
* **Booth Staff:** Scoped to their assigned booth (if set). Can search/verify tickets assigned to their booth, mark them `in_use` or `redeemed`, and—if the booth has prizes—issue a `pending` Prize Claim. Cannot edit catalog prices or view financial totals.
* **Prize Desk:** Can look up any ticket's Prize Claim, view what reward is owed, and mark a `pending` claim as `redeemed`. Can also issue a linked bonus ticket if the prize is another game entry. Cannot sell cash tickets from the main pool.
* **Kitchen Staff:** Sees only the Kitchen Orders queue. Can advance orders through `queued` → `preparing` → `ready` → `delivered` (or `cancelled`). No access to cash sales, ticket generation, or admin settings.

---

## 5. Reliability, Syncing & Edge Cases

You MUST handle all of the following edge cases explicitly:

1. **Double-Sale Race Condition (Two Sellers Tapping at Once):**
   - When assigning the "next available" ticket, use an atomic database transaction with row-level locking (`FOR UPDATE SKIP LOCKED`) so two concurrent requests never receive the same serial number.
2. **Double-Redemption Race Condition (Two Volunteers Scanning the Same Ticket):**
   - All redemptions and prize claims must use atomic conditional updates (only succeed if current status is `sold` or `pending`). If zero rows are updated, return a clear conflict error displaying the exact timestamp and volunteer name of the earlier redemption.
3. **Offline / Flaky Cell Service:**
   - Support an offline action queue in local storage/IndexedDB with idempotency keys on every mutation.
   - Display a persistent connectivity indicator and "Pending Sync (N)" badge.
   - When reconnecting, replay queued actions sequentially. If a queued action conflicts with server state (e.g., a ticket was voided by Admin while the booth volunteer was offline), surface it in a clear **Sync Conflicts** banner for manual reconciliation rather than silently overwriting.
4. **Lost or Disputed Physical Ticket:**
   - Because every ticket stores the buyer's name, assigned booth, and append-only event log, staff can search by **buyer name** as well as serial number to verify ownership and prevent someone else from claiming the prize.
5. **Cross-Booth Bonus Tickets vs. Cash Reconciliation:**
   - Bonus tickets awarded by games (like Lucky Wheel) must always have `is_prize_ticket = true` and `parent_ticket_id` populated. All sales/revenue reports must exclude `is_prize_ticket = true` rows so cash drawers balance accurately at the end of the night.
6. **Wrong Booth / Wrong Ticket Type:**
   - If a guest brings a Photo Booth ticket to the Kitchen or a non-prize game ticket to the Prize Desk, display a prominent amber/red warning showing which booth the ticket actually belongs to.
7. **Ticket Number Typos & Invalid Ranges:**
   - Validate all manual serial lookups against existing batches. Immediately distinguish between `Not Found`, `Available (Unsold)`, `Already Redeemed`, and `Voided` using distinct color-coded status cards.
8. **Duplicate Submissions (Double-Tap on Mobile):**
   - Disable submit buttons immediately while in-flight and attach client-generated idempotency keys so flaky networks retrying a POST request never create duplicate kitchen orders or prize claims.

---

## 6. Step-by-Step Build Guide

Follow this sequence strictly. Verify each phase works before moving to the next:

### Phase 1: Foundation & Database
1. Set up the project repository, database (PostgreSQL), and authentication provider.
2. Create all 8 tables, enums, unique constraints, and indexes described in Section 3.
3. Build a batch-seeding action/function that takes a prefix, start serial, and end serial and bulk-inserts all tickets as `available`.
4. Implement role-based authorization rules (e.g., Row-Level Security policies or API middleware) for all 5 roles.

### Phase 2: Self-Serve Admin Panel
1. Build login/logout and role-based route protection.
2. Create Admin CRUD screens for **Booths**, **Catalog Items** (food, drinks, prizes), **Users**, and **Ticket Batches**.
3. Create an **Audit & Reconciliation** view showing total cash tickets sold vs. prize tickets issued, voided count, redeemed count, and a CSV export button.

### Phase 3: Ticket Seller Flow
1. Build a mobile-first Seller screen with fast booth/item selection and buyer name input.
2. Implement both **manual serial number lookup** and **"Assign Next Available"** (with atomic locking).
3. Auto-create a Kitchen Order whenever a food/drink ticket is sold.
4. Add a Void Ticket confirmation dialog requiring a short reason (logged to Ticket Events).

### Phase 4: Booth Staff, Prize Desk & Kitchen
1. Build the **Booth Check-In** view: large number pad/search input, instant color-coded status card (`Valid`, `Already Redeemed`, `Voided`, `Wrong Booth`), one-tap redeem, and (if prize-enabled) "Issue Prize Claim."
2. Build the **Prize Desk** view: search by serial number or buyer name, display pending reward, support issuing a linked bonus ticket, and atomic "Mark Redeemed" button.
3. Build the **Kitchen Queue** view: auto-refreshing (or realtime) board grouped by status (`Queued`, `Preparing`, `Ready`) with big tap targets to advance orders.

### Phase 5: Reliability, Polish & Smoke Test
1. Add idempotency keys, optimistic UI feedback, disabled in-flight buttons, and the offline queue + conflict banner.
2. Ensure mobile responsiveness (touch targets ≥ 44px) and high-contrast visual states for outdoor/bright-light or dim-hall use.
3. Run an end-to-end smoke test simulating: batch creation (1–100) → selling cash & food tickets → concurrent double-redemption attempt → Lucky Wheel bonus ticket payout → voiding a ticket → verifying cash totals exclude prize tickets.
