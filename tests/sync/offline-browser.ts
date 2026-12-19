/**
 * Scratch self-verification for Phase 5 offline sync (carnival-sync). Not the independent gate.
 * Requires `next start -p 4322` built from this tree with DB_URL=carnival_sync_local.
 *   bun tests/sync/offline-browser.ts
 */
import assert from "node:assert/strict";
import { chromium, type BrowserContext, type Page, type Route } from "playwright";
import { connectSyncDb, SyncHttp, syncOrigin, syncPassword } from "./env";
import { actors, setupSyncFixture, type SyncActor } from "./fixture";

type Sent = { path: string; key: string; operator: string; org: string; body: string; start: number; end?: number; status?: number; replayed?: boolean };
const mutation = /\/api\/(seller\/(sales|voids)|booth\/(check-ins|complete|claims)|prize-desk\/payouts|kitchen\/transitions)$/;

function recorder(ctx: BrowserContext) {
  const state = { mode: "pass" as "pass" | "drop" | "hold", delay: 0, log: [] as Sent[], held: [] as Route[] };
  const ready = ctx.route(mutation, async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    const h = req.headers();
    const entry: Sent = { path: new URL(req.url()).pathname, key: h["idempotency-key"], operator: h["x-carnival-operator"],
      org: h["x-carnival-organization"], body: req.postData() ?? "", start: Date.now() };
    state.log.push(entry);
    if (state.mode === "hold") { state.held.push(route); return; }
    const drop = state.mode === "drop";
    if (drop) state.mode = "pass";
    if (state.delay) await Bun.sleep(state.delay);
    const response = await route.fetch();
    const json = await response.json().catch(() => null) as { replayed?: boolean } | null;
    Object.assign(entry, { status: response.status(), replayed: json?.replayed, end: Date.now() });
    if (drop) return route.abort("failed");
    return route.fulfill({ response });
  });
  return { state, ready, reached: () => state.log.filter((row) => row.status !== undefined),
    async release() { for (const route of state.held.splice(0)) await route.abort("failed").catch(() => {}); } };
}

async function until(label: string, check: () => Promise<boolean> | boolean, timeout = 20_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await Bun.sleep(150);
  }
  throw new Error(`Timed out: ${label}`);
}
const text = (page: Page, id: string) => page.getByTestId(id).innerText();
const waitBadge = (page: Page, id: string, value: string | RegExp, timeout?: number) =>
  until(`${id} = ${value}`, async () => { const t = await text(page, id); return typeof value === "string" ? t === value : value.test(t); }, timeout);
const handoff = async (page: Page) => (await page.getByText(/Hand out only|Check-in confirmed\. Accept only/).count()) > 0;
type Stored = { key: string; state: string; body?: string; summary: string; cause?: unknown };
/** Reads the persisted IndexedDB queue records exactly as stored. */
const queues = (page: Page) => page.evaluate(() => new Promise<Record<string, Stored[]>>((resolve, reject) => {
  const open = indexedDB.open("carnival-operational-sync");
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const db = open.result;
    if (!db.objectStoreNames.contains("queues")) { db.close(); resolve({}); return; }
    const store = db.transaction("queues").objectStore("queues");
    const keys = store.getAllKeys();
    const values = store.getAll();
    values.onsuccess = () => {
      db.close();
      resolve(Object.fromEntries(keys.result.map((key, i) => [String(key), values.result[i] as Stored[]])));
    };
    values.onerror = () => reject(values.error);
  };
}));

async function login(ctx: BrowserContext, actor: SyncActor, orgName: string, path = "/seller") {
  const page = await ctx.newPage();
  page.setDefaultTimeout(20_000);
  await page.goto("/sign-in");
  const form = page.getByRole("form", { name: "Sign in" });
  await form.getByLabel("Email").fill(actors[actor].email);
  await form.getByLabel("Password").fill(syncPassword);
  for (let attempt = 0; ; attempt++) {
    const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/auth/sign-in/email")),
      form.getByRole("button", { name: "Sign in" }).click()]);
    if (res.status() === 429 && attempt < 3) { await Bun.sleep((Number(await res.headerValue("X-Retry-After")) || 10) * 1000 + 200); continue; }
    assert.equal(res.status(), 200, `${actor} sign-in`);
    break;
  }
  await page.waitForURL("**/organizations");
  await page.getByRole("button", { name: `Select ${orgName}` }).click();
  await page.waitForURL("**/operator");
  await page.goto(path);
  await waitBadge(page, "sync-connectivity", "Online");
  return page;
}

async function fillSale(page: Page, f: Awaited<ReturnType<typeof setupSyncFixture>>, buyer: string, batch = f.batches.queue, booth = f.booths.ring) {
  await until("sale options", async () => await page.locator("#seller-batch option").count() > 1);
  await page.locator("#seller-batch").selectOption(batch);
  await page.locator("#seller-booth").selectOption(booth);
  await page.locator("#seller-sale-buyer").fill(buyer);
  await page.locator("#seller-cash").fill("5.00");
}
const assign = (page: Page) => page.getByRole("button", { name: "Assign next available" });

const north = "Sync North Carnival";
const results: string[] = [];
const pass = (name: string) => { results.push(name); console.log(`PASS ${name}`); };

const f = await setupSyncFixture();
const db = await connectSyncDb();
type SoldRow = { code: string; serial: number; soldBy: string; orgId: string; events: number };
const sold = async (buyer: string): Promise<SoldRow[]> => db`SELECT t.display_code AS code, t.serial_number AS serial, t.sold_by AS "soldBy", t.org_id AS "orgId",
  (SELECT count(*)::int FROM carnival.ticket_events e WHERE e.ticket_id = t.id AND e.event_type = 'sold') AS events
  FROM carnival.tickets t WHERE t.buyer_name = ${buyer} ORDER BY t.serial_number`;
const receipts = async (key: string) => (await db`SELECT count(*)::int AS n FROM carnival.mutation_receipts WHERE idempotency_key = ${key}`)[0].n as number;
const fingerprint = async () => (await db`SELECT
  (SELECT md5(string_agg(id::text || status || coalesce(buyer_name, ''), ',' ORDER BY id)) FROM carnival.tickets) AS tickets,
  (SELECT count(*)::int FROM carnival.ticket_events) AS events,
  (SELECT count(*)::int FROM carnival.mutation_receipts) AS receipts,
  (SELECT count(*)::int FROM carnival.kitchen_orders) AS orders,
  (SELECT count(*)::int FROM carnival.prize_claims) AS claims`)[0];

// ---- Server contracts (no browser) ----
{
  const owner = f.ownerJar;
  const before = await fingerprint();
  const bodies: [string, object][] = [
    ["seller/sales", { mode: "exact", code: "QUEUE-0039", boothId: f.booths.ring, buyerName: "Header Probe", cashAmountCents: 100 }],
    ["seller/voids", { code: "QUEUE-0037", reason: "header probe", refundAmountCents: 0 }],
    ["booth/check-ins", { boothId: f.booths.ring, code: "QUEUE-0037" }],
    ["booth/complete", { boothId: f.booths.ring, code: "QUEUE-0037" }],
    ["booth/claims", { boothId: f.booths.ring, code: "QUEUE-0037", reward: { kind: "bonus", boothId: f.booths.ring } }],
    ["prize-desk/payouts", { code: "QUEUE-0037" }],
    ["kitchen/transitions", { orderId: crypto.randomUUID(), expectedStatus: "queued", nextStatus: "preparing" }],
  ];
  for (const [path, body] of bodies) {
    const res = await owner.json<{ error: { code: string } }>(owner.request(`/api/${path}`, body, { "X-Carnival-Organization": f.org.north }), 400, `${path} without key`);
    assert.equal(res.error.code, "INVALID_IDEMPOTENCY_KEY", path);
    for (const [header, value, code] of [["X-Carnival-Operator", f.people.seller, "ACTIVE_OPERATOR_CHANGED"], ["X-Carnival-Organization", f.org.south, "ACTIVE_ORGANIZATION_CHANGED"]] as const) {
      const mismatch = await owner.json<{ error: { code: string } }>(owner.request(`/api/${path}`, body,
        { "X-Carnival-Organization": f.org.north, [header]: value, "Idempotency-Key": crypto.randomUUID() }), 409, `${path} ${header} mismatch`);
      assert.equal(mismatch.error.code, code, `${path} ${header}`);
    }
  }
  assert.deepEqual(await fingerprint(), before, "rejected requests changed state");
  const key = crypto.randomUUID();
  const sale = { mode: "exact", code: "QUEUE-0039", boothId: f.booths.ring, buyerName: "Key Reuse", cashAmountCents: 100 };
  const headers = { "X-Carnival-Organization": f.org.north, "X-Carnival-Operator": (await owner.json<{ data: { userId: string } }>(owner.request("/api/sync/context"), 200, "context")).data.userId, "Idempotency-Key": key };
  await owner.json(owner.request("/api/seller/sales", sale, headers), 201, "first sale");
  const replay = await owner.json<{ replayed: boolean }>(owner.request("/api/seller/sales", sale, headers), 200, "replay");
  assert.equal(replay.replayed, true);
  const changed = await owner.json<{ error: { code: string } }>(owner.request("/api/seller/sales", { ...sale, buyerName: "Changed" }, headers), 409, "changed payload");
  assert.equal(changed.error.code, "IDEMPOTENCY_KEY_REUSED");
  assert.deepEqual((await sold("Key Reuse")).map((r) => r.events), [1]);
  assert.equal((await sold("Changed")).length, 0);
  const anon = await new SyncHttp().json<{ error: { code: string } }>(new SyncHttp().request("/api/sync/context"), 401, "anonymous context");
  assert.equal(anon.error.code, "UNAUTHENTICATED");
  pass("server: all 7 station routes require Idempotency-Key; mismatched X-Carnival-Operator/Organization → 409 with no DB change; same key + changed payload → IDEMPOTENCY_KEY_REUSED; replay → replayed:true");
}

const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
const phone = { baseURL: syncOrigin, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
try {
  // ---- Lost response after a committed sale ----
  const sellerCtx = await browser.newContext(phone);
  const sellerNet = recorder(sellerCtx);
  await sellerNet.ready;
  const tab1 = await login(sellerCtx, "seller", north);
  {
    sellerNet.state.mode = "drop";
    await fillSale(tab1, f, "Lost Response Buyer");
    await assign(tab1).click();
    const retry = tab1.getByRole("button", { name: "Retry same sale" });
    await retry.waitFor();
    assert.ok(await tab1.getByText("Outcome unconfirmed").isVisible());
    assert.equal(await text(tab1, "sync-pending"), "Pending Sync (1)");
    assert.equal(await handoff(tab1), false);
    assert.equal((await sold("Lost Response Buyer"))[0]?.events, 1, "first attempt committed");
    await retry.click();
    await tab1.getByRole("heading", { name: "Sale already recorded" }).waitFor();
    assert.ok(await tab1.getByText("Do not hand out another ticket.").isVisible());
    assert.equal(await handoff(tab1), false);
    const sent = sellerNet.reached();
    assert.equal(sent.length, 2);
    assert.equal(sent[0].key, sent[1].key);
    assert.equal(sent[0].body, sent[1].body);
    assert.deepEqual([sent[0].operator, sent[0].org], [f.people.seller, f.org.north]);
    assert.deepEqual([sent[0].status, sent[1].status, sent[1].replayed], [201, 200, true]);
    const rows = await sold("Lost Response Buyer");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].events, 1);
    assert.equal(await receipts(sent[0].key), 1);
    await waitBadge(tab1, "sync-pending", "Pending Sync (0)");
    assert.deepEqual(await queues(tab1), {});
    pass(`lost response: committed ${rows[0].code}, response dropped → "Outcome unconfirmed", Pending Sync (1), no handoff; "Retry same sale" resent same key/body → replayed:true "Sale already recorded"; 1 ticket, 1 sold event, 1 receipt`);
  }

  // ---- Lost response, then auto replay on reconnect (no manual retry) ----
  {
    await tab1.getByRole("button", { name: "Start another sale" }).click();
    sellerNet.state.log.length = 0;
    sellerNet.state.mode = "drop";
    await fillSale(tab1, f, "Lost Reconnect Buyer");
    await assign(tab1).click();
    await tab1.getByRole("button", { name: "Retry same sale" }).waitFor();
    const dropped = Date.now();
    await sellerCtx.setOffline(true);
    await waitBadge(tab1, "sync-connectivity", "Offline");
    await sellerCtx.setOffline(false);
    await until("auto replay", () => sellerNet.reached().length === 2);
    const sent = sellerNet.reached();
    assert.ok(sent[1].start - dropped < 5_000, "reconnect bypassed transport backoff");
    assert.deepEqual([sent[1].key, sent[1].body, sent[1].replayed], [sent[0].key, sent[0].body, true]);
    await tab1.getByText("Action no longer pending").waitFor();
    assert.equal(await handoff(tab1), false);
    assert.deepEqual((await sold("Lost Reconnect Buyer")).map((r) => r.events), [1]);
    await waitBadge(tab1, "sync-pending", "Pending Sync (0)");
    pass(`reconnect auto-replay: dropped committed response replayed ${sent[1].start - dropped}ms after drop (backoff skipped on 'online'), same key/body, replayed:true, background receipt shows "Action no longer pending" without handoff`);
  }

  // ---- Two tabs, offline queue, held transport, cold reload, FIFO ----
  {
    await tab1.reload();
    await waitBadge(tab1, "sync-connectivity", "Online");
    const tab2 = await sellerCtx.newPage();
    await tab2.goto("/seller");
    await waitBadge(tab2, "sync-connectivity", "Online");
    await fillSale(tab1, f, "FIFO First");
    await fillSale(tab2, f, "FIFO Second");
    sellerNet.state.log.length = 0;
    await sellerCtx.setOffline(true);
    await waitBadge(tab1, "sync-connectivity", "Offline");
    await waitBadge(tab2, "sync-connectivity", "Offline");
    await assign(tab1).click();
    await tab1.getByRole("button", { name: "Retry same sale" }).waitFor();
    await assign(tab2).click();
    await tab2.getByRole("button", { name: "Retry same sale" }).waitFor();
    await waitBadge(tab1, "sync-pending", "Pending Sync (2)");
    await waitBadge(tab2, "sync-pending", "Pending Sync (2)");
    const [queued] = Object.values(await queues(tab1));
    assert.deepEqual(queued.map((row) => JSON.parse(row.body!).buyerName), ["FIFO First", "FIFO Second"]);
    assert.equal(sellerNet.state.log.length, 0, "nothing sent while offline");
    sellerNet.state.mode = "hold";
    await sellerCtx.setOffline(false);
    await until("first held send", () => sellerNet.state.log.length >= 1);
    await Bun.sleep(1_500);
    assert.equal(sellerNet.state.log.length, 1, "one runner across tabs; second waits");
    assert.equal(sellerNet.state.log[0].key, queued[0].key, "FIFO head first");
    await Promise.all([tab1.reload(), tab2.reload()]);
    await sellerNet.release();
    await waitBadge(tab1, "sync-pending", /Pending Sync \(2\)/);
    const [afterReload] = Object.values(await queues(tab1));
    assert.deepEqual(afterReload.map((row) => [row.key, row.body]), queued.map((row) => [row.key, row.body]), "keys and payloads survive reload");
    sellerNet.state.mode = "pass";
    sellerNet.state.delay = 1_500;
    await sellerNet.release();
    await waitBadge(tab1, "sync-pending", "Pending Sync (0)", 60_000);
    await waitBadge(tab2, "sync-pending", "Pending Sync (0)");
    sellerNet.state.delay = 0;
    const sent = sellerNet.reached();
    assert.deepEqual(sent.map((row) => row.key), queued.map((row) => row.key), "each intent reached the server once, in order");
    assert.ok(sent[1].start >= sent[0].end!, "second send started only after the first response");
    for (const row of sellerNet.state.log) {
      const original = queued.find((q) => q.key === row.key);
      assert.equal(row.body, original?.body, "every attempt used the original payload");
    }
    const first = await sold("FIFO First");
    const second = await sold("FIFO Second");
    assert.ok(first.length === 1 && second.length === 1 && first[0].serial < second[0].serial);
    assert.equal(first[0].events + second[0].events, 2);
    assert.ok(!(await handoff(tab1)) && !(await handoff(tab2)));
    pass(`two tabs offline: Pending Sync (2) in both; on reconnect one send in flight across tabs (FIFO head ${first[0].code}); cold reload of both tabs with transport held kept both keys/payloads; replay reached server once per key, second only after first response; ${first[0].code} < ${second[0].code}; no handoff`);

    // ---- Rapid taps and simultaneous identical taps in two tabs ----
    await tab1.reload();
    await waitBadge(tab1, "sync-connectivity", "Online");
    sellerNet.state.log.length = 0;
    await fillSale(tab1, f, "Rapid Tap Buyer");
    await tab1.evaluate(() => {
      const button = Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Assign next available")!;
      for (let i = 0; i < 4; i++) button.click();
    });
    await tab1.getByRole("heading", { name: "Sale confirmed" }).waitFor();
    assert.equal(sellerNet.state.log.length, 1, "rapid taps send once");
    const rapid = await sold("Rapid Tap Buyer");
    assert.ok(await tab1.getByText(`Hand out only the printed ticket marked ${rapid[0].code}.`).isVisible(), "fresh first-try handoff");
    assert.equal(rapid.length, 1);

    await tab1.getByRole("button", { name: "Start another sale" }).click();
    await tab2.reload();
    await waitBadge(tab2, "sync-connectivity", "Online");
    sellerNet.state.log.length = 0;
    sellerNet.state.delay = 800;
    await fillSale(tab1, f, "Twin Tab Buyer");
    await fillSale(tab2, f, "Twin Tab Buyer");
    const tap = (page: Page) => page.evaluate(() =>
      Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Assign next available")!.click());
    await Promise.all([tap(tab1), tap(tab2)]);
    await until("twin settled", async () => (await sold("Twin Tab Buyer")).length > 0 && (await text(tab1, "sync-pending")) === "Pending Sync (0)");
    await Bun.sleep(1_500);
    sellerNet.state.delay = 0;
    assert.equal(sellerNet.state.log.length, 1, "identical intents from two tabs join one queued intent");
    assert.equal((await sold("Twin Tab Buyer")).length, 1);
    const handoffs = Number(await handoff(tab1)) + Number(await handoff(tab2));
    assert.ok(handoffs <= 1, "at most the sending tab presents handoff");
    pass(`rapid duplicates: 4 synchronous taps → 1 request, fresh "Sale confirmed" handoff for ${rapid[0].code}; identical sale tapped in two tabs at once → 1 request, 1 ticket, handoff in at most the sending tab (${handoffs})`);
    await tab2.close();
  }

  // ---- Booth check-in queued offline while another operator voids ----
  {
    const boothCtx = await browser.newContext(phone);
    const boothNet = recorder(boothCtx);
    await boothNet.ready;
    const booth = await login(boothCtx, "ringA", north, "/booth");
    await booth.getByRole("searchbox", { name: "Printed ticket code" }).fill("QUEUE-0037");
    await booth.getByRole("button", { name: "Find" }).click();
    const checkIn = booth.getByRole("button", { name: "Check in QUEUE-0037" });
    await checkIn.waitFor();
    await boothCtx.setOffline(true);
    await waitBadge(booth, "sync-connectivity", "Offline");
    await checkIn.click();
    await booth.getByRole("button", { name: "Retry same request" }).waitFor();
    await waitBadge(booth, "sync-pending", "Pending Sync (1)");
    assert.equal(await handoff(booth), false);
    const voided = await f.ownerJar.json<{ data: { status: string } }>(f.ownerJar.request("/api/seller/voids",
      { code: "QUEUE-0037", reason: "Sync offline conflict test", refundAmountCents: 0 },
      { "X-Carnival-Organization": f.org.north, "Idempotency-Key": crypto.randomUUID() }), 200, "owner void");
    assert.equal(voided.data.status, "voided");
    await boothCtx.setOffline(false);
    const summary = booth.getByText("Sync Conflicts (1)", { exact: true });
    await summary.waitFor();
    await summary.click();
    const article = booth.getByRole("article", { name: "Check in ticket QUEUE-0037" });
    await article.waitFor();
    const detail = await article.innerText();
    for (const expected of ["TICKET_VOIDED", "HTTP 409", "Sync North Owner", "voided", "QUEUE-0037"]) assert.ok(detail.includes(expected), `conflict shows ${expected}: ${detail}`);
    assert.equal(await text(booth, "sync-pending"), "Pending Sync (0)");
    const key = boothNet.reached()[0].key;
    assert.equal(boothNet.reached()[0].status, 409);
    await booth.reload();
    await booth.getByText("Sync Conflicts (1)", { exact: true }).waitFor();
    const [stored] = Object.values(await queues(booth));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].state, "conflict");
    assert.equal(stored[0].body, undefined, "conflict drops the request body");
    const [ticket] = await db`SELECT status, redeemed_by AS "redeemedBy",
      (SELECT count(*)::int FROM carnival.ticket_events e WHERE e.ticket_id = t.id AND e.event_type IN ('checked_in', 'redeemed')) AS uses
      FROM carnival.tickets t WHERE org_id = ${f.org.north} AND display_code = 'QUEUE-0037'`;
    assert.deepEqual({ ...ticket }, { status: "voided", redeemedBy: null, uses: 0 });
    assert.equal(await receipts(key), 0, "conflict rolled back its receipt");
    await booth.getByText("Sync Conflicts (1)", { exact: true }).click();
    await booth.getByRole("button", { name: "Acknowledge conflict" }).click();
    await booth.getByText("Conflict acknowledged. No server record was changed.").waitFor();
    assert.equal(await booth.getByText("Sync Conflicts (0)").count(), 1);
    assert.deepEqual(await queues(booth), {});
    assert.equal(boothNet.reached().length, 1, "conflict not resubmitted");
    pass("void while offline: queued booth check-in replayed on reconnect → 409 TICKET_VOIDED shown in Sync Conflicts (1) with actor 'Sync North Owner' and time; survives reload; ticket stays voided with no check-in/redeem event or receipt; Acknowledge removes it without resubmitting");
    await boothCtx.close();
  }

  // ---- Expired session pauses; another operator never sends the old intent; original operator resumes ----
  {
    sellerNet.state.log.length = 0;
    await tab1.reload();
    await waitBadge(tab1, "sync-connectivity", "Online");
    await fillSale(tab1, f, "Expired Session Buyer");
    await sellerCtx.setOffline(true);
    await waitBadge(tab1, "sync-connectivity", "Offline");
    await assign(tab1).click();
    await tab1.getByRole("button", { name: "Retry same sale" }).waitFor();
    const before = await queues(tab1);
    const [oldQueueKey] = Object.keys(before);
    const intentKey = before[oldQueueKey][0].key;
    await db`UPDATE neon_auth.session SET "expiresAt" = now() - interval '1 minute' WHERE "userId" = ${f.people.seller}`;
    await sellerCtx.setOffline(false);
    await waitBadge(tab1, "sync-connectivity", "Session expired");
    await waitBadge(tab1, "sync-pending", "Pending Sync (paused)");
    assert.ok(await tab1.getByRole("link", { name: "Sign in to resume" }).isVisible());
    await Bun.sleep(5_000);
    assert.equal(sellerNet.state.log.length, 0, "no send under expired session");

    await sellerCtx.clearCookies();
    const other = await login(sellerCtx, "otherSeller", north);
    await waitBadge(other, "sync-pending", "Pending Sync (0)");
    await waitBadge(tab1, "sync-connectivity", "Active operator or event changed");
    await Bun.sleep(5_000);
    assert.equal(sellerNet.state.log.length, 0, "old operator's intent not sent under another operator");
    assert.deepEqual((await queues(other))[oldQueueKey], before[oldQueueKey], "old intent preserved under its own scope");
    assert.equal((await sold("Expired Session Buyer")).length, 0);
    await other.close();

    await sellerCtx.clearCookies();
    const resumed = await login(sellerCtx, "seller", north);
    await waitBadge(resumed, "sync-pending", "Pending Sync (0)");
    const sent = sellerNet.reached();
    assert.deepEqual(sent.map((row) => [row.key, row.operator, row.status]), [[intentKey, f.people.seller, 201]]);
    const rows = await sold("Expired Session Buyer");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].soldBy, f.people.seller);
    assert.equal(await handoff(resumed), false);
    pass("expired session: queued sale paused with 'Session expired' / 'Pending Sync (paused)' and no send; another operator in the same browser saw Pending Sync (0), old tab paused as 'Active operator or event changed', nothing sent; original operator re-signed in and the original key replayed once as that operator, no handoff");
    await sellerCtx.close();
  }

  // ---- Organization switch pauses; never sent into the other org ----
  {
    const dualCtx = await browser.newContext(phone);
    const dualNet = recorder(dualCtx);
    await dualNet.ready;
    const page = await login(dualCtx, "dualSeller", north);
    await fillSale(page, f, "Org Switch Buyer");
    await dualCtx.setOffline(true);
    await waitBadge(page, "sync-connectivity", "Offline");
    await assign(page).click();
    await page.getByRole("button", { name: "Retry same sale" }).waitFor();
    const switchOrg = async (org: string) => {
      const res = await dualCtx.request.post("/api/auth/organization/set-active", { data: { organizationId: org }, headers: { Origin: syncOrigin } });
      assert.equal(res.status(), 200);
    };
    await switchOrg(f.org.south);
    await dualCtx.setOffline(false);
    await waitBadge(page, "sync-connectivity", "Active operator or event changed");
    await waitBadge(page, "sync-pending", "Pending Sync (paused)");
    const southTab = await dualCtx.newPage();
    await southTab.goto("/seller");
    await waitBadge(southTab, "sync-connectivity", "Online");
    assert.equal(await text(southTab, "sync-pending"), "Pending Sync (0)");
    await Bun.sleep(5_000);
    assert.equal(dualNet.state.log.length, 0, "north intent never sent while south is active");
    await southTab.close();
    await switchOrg(f.org.north);
    await waitBadge(page, "sync-pending", "Pending Sync (0)", 30_000);
    const sent = dualNet.reached();
    assert.deepEqual(sent.map((row) => [row.org, row.operator, row.status]), [[f.org.north, f.people.dualSeller, 201]]);
    const rows = await sold("Org Switch Buyer");
    assert.deepEqual(rows.map((row) => [row.orgId, row.soldBy]), [[f.org.north, f.people.dualSeller]]);
    assert.equal(await handoff(page), false);
    await dualCtx.close().catch(() => {});
    pass("org switch: north sale queued offline; active org switched to south → 'Active operator or event changed', Pending Sync (paused), south tab Pending Sync (0), nothing sent; after switching back to north the original intent replayed once into north as the dual seller, no handoff");
  }

  // ---- Kitchen transition and seller void queued offline (Retry same request / Retry same void) ----
  {
    const options = await f.ownerJar.json<{ data: { catalogItems: { id: string; name: string }[] } }>(
      f.ownerJar.request("/api/seller/options", undefined, { "X-Carnival-Organization": f.org.north }), 200, "options");
    const tea = options.data.catalogItems.find((item) => item.name === "Sync Tea")!;
    await f.ownerJar.json(f.ownerJar.request("/api/seller/sales", { mode: "exact", code: "QUEUE-0038", boothId: f.booths.kitchen, buyerName: "Kitchen Queue Buyer", catalogItemId: tea.id },
      { "X-Carnival-Organization": f.org.north, "Idempotency-Key": crypto.randomUUID() }), 201, "tea sale");
    const ownerCtx = await browser.newContext(phone);
    const ownerNet = recorder(ownerCtx);
    await ownerNet.ready;
    const kitchen = await login(ownerCtx, "northOwner", north, "/kitchen");
    const start = kitchen.getByRole("button", { name: "Start preparing QUEUE-0038" });
    await start.waitFor();
    await ownerCtx.setOffline(true);
    await waitBadge(kitchen, "sync-connectivity", "Offline");
    await start.click();
    const retry = kitchen.getByRole("button", { name: "Retry same request" });
    await retry.waitFor();
    assert.ok(await kitchen.getByRole("button", { name: "Leave action queued" }).isVisible());
    await retry.click();
    await waitBadge(kitchen, "sync-pending", "Pending Sync (1)");
    assert.equal(ownerNet.state.log.length, 0, "offline retry sends nothing");
    await ownerCtx.setOffline(false);
    await until("kitchen replay", () => ownerNet.reached().length === 1);
    await waitBadge(kitchen, "sync-pending", "Pending Sync (0)");
    const [order] = await db`SELECT o.status FROM carnival.kitchen_orders o JOIN carnival.tickets t ON t.id = o.ticket_id WHERE t.display_code = 'QUEUE-0038' AND t.org_id = ${f.org.north}`;
    assert.equal(order.status, "preparing");
    assert.equal(await kitchen.getByText(/Hand over the confirmed order/).count(), 0);

    await kitchen.goto("/seller");
    await waitBadge(kitchen, "sync-connectivity", "Online");
    await kitchen.getByText("Lookup / void", { exact: true }).click();
    await kitchen.locator("#seller-lookup-query").fill("QUEUE-0036");
    await kitchen.getByRole("button", { name: "Find tickets" }).click();
    await kitchen.getByRole("button", { name: "Void ticket QUEUE-0036" }).click();
    await kitchen.locator("#seller-void-reason").fill("Sync offline void");
    ownerNet.state.log.length = 0;
    await ownerCtx.setOffline(true);
    await waitBadge(kitchen, "sync-connectivity", "Offline");
    await kitchen.getByRole("button", { name: "Confirm void" }).click();
    await kitchen.getByRole("button", { name: "Retry same void" }).click();
    await waitBadge(kitchen, "sync-pending", "Pending Sync (1)");
    assert.ok(await kitchen.getByText("Do not treat this ticket as voided or issue a refund.", { exact: false }).first().isVisible());
    await ownerCtx.setOffline(false);
    await until("void replay", () => ownerNet.reached().length === 1);
    await waitBadge(kitchen, "sync-pending", "Pending Sync (0)");
    const [ticket] = await db`SELECT status, (SELECT count(*)::int FROM carnival.ticket_events e WHERE e.ticket_id = t.id AND e.event_type = 'voided' AND e.metadata->>'reason' = 'Sync offline void') AS voids
      FROM carnival.tickets t WHERE display_code = 'QUEUE-0036' AND org_id = ${f.org.north}`;
    assert.deepEqual({ ...ticket }, { status: "voided", voids: 1 });
    assert.equal(await kitchen.getByText("Void confirmed").count(), 0);
    pass("kitchen + void: 'Start preparing' and seller void queued offline; 'Retry same request'/'Retry same void' while offline sent nothing; reconnect replayed each once (order preparing, one reasoned void event) with no handoff or 'Void confirmed'");
    await ownerCtx.close();
  }
} finally {
  await browser.close();
  await db.close();
}
console.log(`\n${results.length} sync checks passed against ${syncOrigin} (production next start, carnival_sync_local, Chrome headless).`);
