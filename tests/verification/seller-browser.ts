import assert from "node:assert/strict";
import { type SQL } from "bun";
import { chromium, type Page, type Request } from "playwright";
import type { SellerMutationResponse, SellerSaleReceipt, SellerVoidReceipt } from "../../src/lib/seller-contract";
import { sellerOrigin } from "./isolated";
import { boothDefs, itemDefs, sellerActors, sellerOrgs, sellerPassword, type SellerFixture } from "./seller-fixture";
import { readTicketGraph, sellerReceipts } from "./seller-http";

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

function postResponse(page: Page, endpoint: string) {
  return page.waitForResponse((res) => new URL(res.url()).pathname === endpoint && res.request().method() === "POST");
}

function assertWireIntent(request: Request, org: string, body: object) {
  assert.equal(request.headers()["x-carnival-organization"], org);
  const key = request.headers()["idempotency-key"];
  assert.match(key ?? "", /^[0-9a-f-]{36}$/);
  assert.deepEqual(request.postDataJSON(), body);
  return key;
}

async function signin(page: Page) {
  await page.waitForURL("/sign-in");
  const form = page.getByRole("form", { name: "Sign in" });
  await form.getByLabel("Email").fill(sellerActors.sellerA.email);
  await form.getByLabel("Password").fill(sellerPassword);
  for (let i = 0; i < 2; i++) {
    const [response] = await Promise.all([postResponse(page, "/api/auth/sign-in/email"), button(page, "Sign in").click()]);
    if (response.status() === 429 && i === 0) {
      const retry = Number(await response.headerValue("X-Retry-After"));
      assert.ok(retry > 0 && retry <= 10, "unexpected Better Auth rate limit window");
      await Bun.sleep(retry * 1000 + 100);
      continue;
    }
    assert.equal(response.status(), 200, "seller phone signs in via Better Auth");
    return;
  }
}

async function fitsPhone(page: Page) {
  assert.equal(await page.evaluate(() => window.innerWidth), page.viewportSize()?.width, "wrong CSS phone viewport width");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    "seller caused horizontal scroll at the phone viewport");
}

async function lostResponseReplay(page: Page, db: SQL, f: SellerFixture) {
  const fresh = page.getByRole("region", { name: "Sale confirmed", exact: true });
  await fresh.getByRole("button", { name: "Start another sale" }).tap();
  await page.setViewportSize({ width: 320, height: 760 });
  const entry = page.getByRole("region", { name: "New sale", exact: true });
  await entry.getByRole("button", { name: "Exact ticket", exact: true }).tap();
  await entry.getByRole("searchbox", { name: "Printed ticket code" }).fill("PHONE-0004");
  await entry.getByRole("button", { name: "Check ticket", exact: true }).tap();
  await entry.getByRole("article", { name: "Ticket PHONE-0004" }).getByText("Available (unsold)", { exact: true }).waitFor();
  const body = {
    mode: "exact", code: "PHONE-0004", buyerName: "Mobile Lost Response Buyer", boothId: f.booths.photo, cashAmountCents: 800,
  };
  await entry.getByRole("textbox", { name: "Buyer name" }).fill(body.buyerName);
  await entry.getByRole("combobox", { name: "Destination booth" }).selectOption(f.booths.photo);
  await entry.getByRole("textbox", { name: "Cash amount" }).fill("8.00");
  const saved = Promise.withResolvers<{ original: SellerSaleReceipt; key: string }>();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/seller/sales", async (route) => {
    try {
      // Make the real production request and let it commit. Drop only the
      // response traveling to the browser; no API data is fabricated.
      const fromServer = await route.fetch({ maxRetries: 0 });
      assert.equal(fromServer.status(), 201);
      const wire = await fromServer.json() as SellerMutationResponse<SellerSaleReceipt>;
      assert.equal(wire.replayed, false);
      saved.resolve({ original: wire.data, key: assertWireIntent(route.request(), f.org.north, body) });
      await release.promise;
    } catch (error) {
      saved.reject(error);
    } finally {
      await route.abort("failed");
    }
  }, { times: 1 });
  let first: Awaited<typeof saved.promise>;
  try {
    await entry.getByRole("button", { name: "Confirm exact sale", exact: true }).tap();
    await entry.getByText("Waiting for server confirmation…", { exact: true }).waitFor();
    await entry.getByText("Do not hand out a ticket.", { exact: true }).waitFor();
    assert.equal(await fresh.count(), 0, "pending browser request offered a handoff");
    first = await saved.promise;
    assert.equal(first.original.code, body.code);
  } finally {
    release.resolve();
  }
  const unknown = entry.getByRole("alert");
  await unknown.getByText("Outcome unconfirmed", { exact: true }).waitFor();
  await unknown.getByText(/Do not hand out a ticket/).waitFor();
  assert.equal(await fresh.count(), 0, "lost response offered a handoff");
  assert.ok(await button(page, "Lookup / void").isDisabled(), "unknown write did not block switching panels");
  const [response] = await Promise.all([postResponse(page, "/api/seller/sales"), button(page, "Retry same sale").tap()]);
  assert.equal(response.status(), 200);
  assert.equal(assertWireIntent(response.request(), f.org.north, body), first.key);
  assert.deepEqual(await response.json(), { data: first.original, replayed: true });
  const replay = page.getByRole("region", { name: "Sale already recorded", exact: true });
  await replay.getByText("Do not hand out another ticket.", { exact: true }).waitFor();
  await replay.getByText(body.code, { exact: true }).waitFor();
  assert.equal(await fresh.count(), 0, "historical receipt offered a new handoff");
  const ticket = await readTicketGraph(db, f.org.north, body.code);
  assert.equal(ticket.events.filter((e: { event_type: string }) => e.event_type === "sold").length, 1);
  assert.equal((await sellerReceipts(db, f.org.north, first.key)).length, 1);
  await fitsPhone(page);
}

export async function sellerBrowserGate(db: SQL, f: SellerFixture) {
  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  const org = f.org.north;
  try {
    const page = await browser.newPage({
      baseURL: sellerOrigin, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    });
    page.setDefaultTimeout(12_000);
    await page.goto("/seller", { waitUntil: "networkidle" });
    await signin(page);
    await page.waitForURL("/organizations");
    await button(page, `Select ${sellerOrgs.north.name}`).tap();
    await page.waitForURL("/operator");
    await page.getByRole("link", { name: "Open ticket seller", exact: true }).tap();
    await page.waitForURL("/seller");
    await page.getByRole("heading", { name: "Ticket Seller" }).waitFor();
    await fitsPhone(page);

    const exactBuyer = "Mobile Manual Cash Buyer";
    const freshReceipt = page.getByRole("region", { name: "Sale confirmed", exact: true });
    const entry = page.getByRole("region", { name: "New sale", exact: true });
    await entry.getByRole("button", { name: "Exact ticket", exact: true }).tap();
    const exactButton = entry.getByRole("button", { name: "Confirm exact sale", exact: true });
    assert.ok(await exactButton.isDisabled(), "exact sale enabled before an available lookup");
    await entry.getByRole("searchbox", { name: "Printed ticket code" }).fill("phone-3");
    await entry.getByRole("button", { name: "Check ticket" }).tap();
    const available = entry.getByRole("article", { name: "Ticket PHONE-0003" });
    await available.getByText("Available (unsold)", { exact: true }).waitFor();
    await entry.getByRole("textbox", { name: "Buyer name" }).fill(exactBuyer);
    await entry.getByRole("combobox", { name: "Destination booth" }).selectOption(f.booths.ring);
    await entry.getByRole("textbox", { name: "Cash amount" }).fill("12.50");
    assert.equal(await freshReceipt.count(), 0, "lookup or form entry revealed a handoff receipt");
    const [exactResponse] = await Promise.all([postResponse(page, "/api/seller/sales"), exactButton.tap()]);
    assert.equal(exactResponse.status(), 201);
    const exactKey = assertWireIntent(exactResponse.request(), org, {
      mode: "exact", code: "PHONE-0003", buyerName: exactBuyer, boothId: f.booths.ring, cashAmountCents: 1250,
    });
    await freshReceipt.getByText("Hand out only the printed ticket marked PHONE-0003.", { exact: true }).waitFor();
    const sold = (await exactResponse.json() as SellerMutationResponse<SellerSaleReceipt>).data;
    assert.deepEqual([sold.code, sold.cashAmountCents, sold.kitchenOrderId], ["PHONE-0003", 1250, null]);

    await freshReceipt.getByRole("button", { name: "Start another sale" }).tap();
    assert.equal(await entry.getByRole("textbox", { name: "Buyer name" }).inputValue(), "");
    assert.equal(await entry.getByRole("searchbox", { name: "Printed ticket code" }).inputValue(), "");
    assert.equal(await entry.getByRole("textbox", { name: "Cash amount" }).inputValue(), "");
    await entry.getByRole("button", { name: "Next available", exact: true }).tap();
    await entry.getByRole("combobox", { name: "Printed batch" }).selectOption(f.batches.PHONE);
    const foodBuyer = "Mobile Popcorn Buyer";
    await entry.getByRole("textbox", { name: "Buyer name" }).fill(foodBuyer);
    await entry.getByRole("combobox", { name: "Destination booth" }).selectOption(f.booths.kitchen);
    const next = entry.getByRole("button", { name: "Assign next available", exact: true });
    assert.ok(await next.isDisabled(), "food next sale enabled without choosing priced food");
    const menu = entry.getByRole("combobox", { name: "Food or drink item" });
    assert.equal(await menu.locator("option").filter({ hasText: /Fixture Popcorn/ }).count(), 1);
    assert.equal(await menu.locator("option").filter({ hasText: /Fixture Retired Tea|Fixture Not Food/ }).count(), 0);
    await menu.selectOption(f.items.popcorn);
    const [foodResponse] = await Promise.all([postResponse(page, "/api/seller/sales"), next.tap()]);
    assert.equal(foodResponse.status(), 201);
    const foodKey = assertWireIntent(foodResponse.request(), org, {
      mode: "next", batchId: f.batches.PHONE, buyerName: foodBuyer, boothId: f.booths.kitchen, catalogItemId: f.items.popcorn,
    });
    assert.notEqual(foodKey, exactKey);
    await freshReceipt.getByText("Hand out only the printed ticket marked PHONE-0001.", { exact: true }).waitFor();
    await freshReceipt.getByText("Kitchen order recorded.", { exact: true }).waitFor();
    const food = (await foodResponse.json() as SellerMutationResponse<SellerSaleReceipt>).data;
    assert.equal(food.cashAmountCents, itemDefs.popcorn.cents);
    assert.ok(food.kitchenOrderId);
    await fitsPhone(page);

    await lostResponseReplay(page, db, f);
    await button(page, "Lookup / void").tap();
    const lookup = page.getByRole("region", { name: "Find a ticket", exact: true });
    await lookup.getByRole("group", { name: "Search by" }).getByRole("button", { name: "Buyer name", exact: true }).tap();
    await lookup.getByRole("searchbox", { name: "Buyer name" }).fill("mobile popcorn");
    await lookup.getByRole("button", { name: "Find tickets", exact: true }).tap();
    const card = lookup.getByRole("article", { name: "Ticket PHONE-0001" });
    await card.getByText("Sold", { exact: true }).waitFor();
    const voidTrigger = card.getByRole("button", { name: "Void ticket PHONE-0001", exact: true });
    await voidTrigger.tap();
    const dialog = page.getByRole("dialog", { name: "Void ticket PHONE-0001?", exact: true });
    await dialog.waitFor();
    const confirm = dialog.getByRole("button", { name: "Confirm void", exact: true });
    assert.ok(await confirm.isDisabled(), "void allowed a blank reason");
    const reason = dialog.getByRole("textbox", { name: "Reason (required)" });
    assert.ok(await reason.evaluate((el) => el === document.activeElement), "modal reason not focused");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.ok(await voidTrigger.evaluate((el) => el === document.activeElement), "focus did not return after cancelling");
    await voidTrigger.tap();
    await reason.fill("   ");
    assert.ok(await confirm.isDisabled(), "void allowed a whitespace-only reason");
    const explanation = "Mobile guest cancelled their unserved order";
    await reason.fill(explanation);
    const refund = dialog.getByRole("textbox", { name: "Cash refund (optional)" });
    await refund.fill("3.01");
    await confirm.tap();
    await dialog.getByText("Enter a valid refund", { exact: true }).waitFor();
    await refund.fill("1.25");
    const [voidResponse] = await Promise.all([postResponse(page, "/api/seller/voids"), confirm.tap()]);
    assert.equal(voidResponse.status(), 200);
    const voidKey = assertWireIntent(voidResponse.request(), org, { code: "PHONE-0001", reason: explanation, refundAmountCents: 125 });
    assert.notEqual(voidKey, foodKey);
    await lookup.getByRole("heading", { name: "Void confirmed", exact: true }).waitFor();
    assert.equal(await dialog.count(), 0);
    await lookup.getByText("Do not accept this ticket.", { exact: true }).waitFor();
    const receipt = (await voidResponse.json() as SellerMutationResponse<SellerVoidReceipt>).data;
    assert.equal(receipt.cancelledKitchenOrderId, food.kitchenOrderId);
    await fitsPhone(page);

    const g = await readTicketGraph(db, org, sold.code);
    const q = await readTicketGraph(db, org, food.code);
    assert.deepEqual([g.ticket.buyer_name, g.ticket.cash_amount_cents, g.ticket.status, g.orders.length],
      [exactBuyer, 1250, "sold", 0]);
    assert.deepEqual([
      q.ticket.buyer_name, q.ticket.cash_amount_cents, q.ticket.status, q.ticket.void_reason,
      q.ticket.refund_amount_cents, q.orders[0].status,
    ], [foodBuyer, itemDefs.popcorn.cents, "voided", explanation, 125, "cancelled"]);
    assert.equal(q.orders.length, 1);
    for (const phase of ["created", "sold", "kitchen_ordered", "voided"]) {
      assert.equal(q.events.filter((event: { event_type: string }) => event.event_type === phase).length, 1);
    }
    await db`UPDATE carnival.staff_profiles SET booth_id=${f.booths.ring} WHERE org_id=${org} AND user_id=${f.actors.sellerA}`;
    try {
      await page.goto("/seller");
      await button(page, "Lookup / void").tap();
      await lookup.getByRole("searchbox", { name: "Printed ticket code" }).fill("PHONE-0001");
      await lookup.getByRole("button", { name: "Find tickets", exact: true }).tap();
      const redacted = lookup.getByRole("alert");
      await redacted.getByText("Wrong booth", { exact: true }).waitFor();
      await redacted.getByText(`This belongs to ${boothDefs.kitchen.name}.`, { exact: true }).waitFor();
      assert.ok(!(await redacted.textContent())?.includes(foodBuyer), "wrong-booth UI disclosed the buyer");
      assert.equal(await lookup.getByRole("article").count(), 0, "wrong booth rendered ticket details");
    } finally {
      await db`UPDATE carnival.staff_profiles SET booth_id=NULL WHERE org_id=${org} AND user_id=${f.actors.sellerA}`;
    }
    await button(page, "Sign out").tap();
    await page.waitForURL("/sign-in");
    await page.goto("/seller");
    await page.waitForURL("/sign-in");
  } finally {
    await browser.close();
  }
}
