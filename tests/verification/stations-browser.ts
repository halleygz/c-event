import assert from "node:assert/strict";
import { type SQL } from "bun";
import { chromium, type Browser, type Page, type Request } from "playwright";
import type { BoothClaimReceipt, BoothTicketReceipt, KitchenTransitionReceipt, PrizePayoutReceipt, StationMutationResponse } from "../../src/lib/station-contract";
import { stationsOrigin } from "./isolated";
import { boothLabel } from "./stations-expect";
import { stationActors, stationOrgs, stationSales, stationsPassword, type StationsFixture } from "./stations-fixture";
import { stationGraph, stationReceipts } from "./stations-http";

const open = {
  booth: ["Open booth check-in", "Booth check-in"],
  "prize-desk": ["Open prize desk", "Prize desk"],
  kitchen: ["Open kitchen board", "Kitchen board"],
} as const;
function btn(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}
function posted(page: Page, path: string) {
  return page.waitForResponse((res) => new URL(res.url()).pathname === path && res.request().method() === "POST");
}
function intent(request: Request, f: StationsFixture, body: object) {
  const headers = request.headers();
  assert.equal(headers["x-carnival-organization"], f.org.north);
  assert.match(headers["idempotency-key"] ?? "", /^[0-9a-f-]{36}$/);
  assert.deepEqual(request.postDataJSON(), body);
  return headers["idempotency-key"];
}

async function fit(page: Page) {
  assert.equal(await page.evaluate(() => window.innerWidth), page.viewportSize()?.width);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "station overflows phone viewport");
}

async function phone(
  browser: Browser, actor: keyof typeof stationActors, path: keyof typeof open, width = 390,
) {
  const page = await browser.newPage({
    baseURL: stationsOrigin, viewport: { width, height: 844 }, isMobile: true, hasTouch: true,
  });
  page.setDefaultTimeout(15_000);
  await page.goto(`/${path}`, { waitUntil: "networkidle" });
  await page.waitForURL("/sign-in");
  const form = page.getByRole("form", { name: "Sign in" });
  await form.getByLabel("Email").fill(stationActors[actor].email);
  await form.getByLabel("Password").fill(stationsPassword);
  for (let attempt = 0; attempt < 2; attempt++) {
    const [res] = await Promise.all([posted(page, "/api/auth/sign-in/email"), btn(page, "Sign in").tap()]);
    if (res.status() === 429 && attempt === 0) {
      const wait = Number(await res.headerValue("X-Retry-After"));
      assert.ok(wait > 0 && wait <= 10);
      await Bun.sleep(wait * 1_000 + 100);
    } else {
      assert.equal(res.status(), 200, `${actor} phone sign-in`);
      break;
    }
  }
  await page.waitForURL("/organizations");
  await btn(page, `Select ${stationOrgs.north.name}`).tap();
  await page.waitForURL("/operator");
  for (const [other, [label]] of Object.entries(open)) {
    if (other !== path) assert.equal(await page.getByRole("link", { name: label, exact: true }).count(), 0);
  }
  await page.getByRole("link", { name: open[path][0], exact: true }).tap();
  await page.waitForURL(`/${path}`);
  await page.getByRole("heading", { name: open[path][1], exact: true }).waitFor();
  await fit(page);
  return page;
}
async function find(page: Page, q: string, label = "Printed ticket code") {
  await page.getByRole("searchbox", { name: label, exact: true }).fill(q);
  await btn(page, "Find").tap();
}
async function signOut(page: Page) {
  await btn(page, "Sign out").tap();
  await page.waitForURL("/sign-in");
}

async function browserRing(browser: Browser, f: StationsFixture) {
  const page = await phone(browser, "ringA", "booth");
  const selector = page.getByRole("combobox", { name: "Your booth" });
  await selector.waitFor();
  assert.equal(await selector.inputValue(), f.booths.ring);
  assert.ok(await selector.isDisabled());
  await page.getByText("Number pad", { exact: true }).tap();
  const code = stationSales.phoneBooth.code;
  await page.getByRole("searchbox", { name: "Printed ticket code" }).fill("RING-");
  await btn(page, `Digit ${Number(code.slice(-1))}`).tap();
  await btn(page, "Find").tap();
  const card = page.getByRole("article", { name: `Ticket ${code}` });
  await card.getByText("Valid — sold", { exact: true }).waitFor();
  const [res] = await Promise.all([posted(page, "/api/booth/check-ins"), btn(page, `Check in ${code}`).tap()]);
  assert.equal(res.status(), 200);
  intent(res.request(), f, { boothId: f.booths.ring, code });
  await page.getByText("Check-in confirmed. Accept only this ticket.", { exact: true }).waitFor();
  const accepted = (await res.json() as StationMutationResponse<BoothTicketReceipt>).data;
  assert.equal(accepted.status, "redeemed");
  await btn(page, "Find another ticket").tap();
  await find(page, code);
  await card.getByText("Already redeemed", { exact: true }).waitFor();
  assert.equal(await card.getByRole("button").count(), 0);
  await find(page, stationSales.wrongBooth.code);
  const warning = page.getByRole("main").getByRole("alert").filter({
    has: page.getByText("Wrong booth", { exact: true }),
  });
  await warning.getByText("Wrong booth", { exact: true }).waitFor();
  assert.match(await warning.textContent() ?? "", new RegExp(boothLabel(f, "photo").boothName));
  assert.ok(!(await warning.textContent())?.includes(stationSales.wrongBooth.buyer));
  assert.equal(await page.getByRole("article").count(), 0);
  await signOut(page);
}

async function browserClaims(browser: Browser, f: StationsFixture) {
  const page = await phone(browser, "wheelA", "booth");
  const cases = [
    [stationSales.phoneWinner.code, `bonus:${f.booths.photo}`, { kind: "bonus", boothId: f.booths.photo }, "bonus"],
    [stationSales.phoneVoucher.code, `item:${f.items.popcorn}`, { kind: "catalog", catalogItemId: f.items.popcorn }, "food"],
  ] as const;
  for (const [code, value, reward, kind] of cases) {
    await find(page, code);
    const [play] = await Promise.all([posted(page, "/api/booth/check-ins"), btn(page, `Check in ${code}`).tap()]);
    assert.equal(play.status(), 200);
    assert.equal((await play.json() as StationMutationResponse<BoothTicketReceipt>).data.status, "in_use");
    await btn(page, "Find another ticket").tap();
    await find(page, code);
    await btn(page, `Issue claim for ${code}`).tap();
    const confirm = btn(page, "Confirm prize claim");
    assert.ok(await confirm.isDisabled());
    await page.getByRole("combobox", { name: "Reward", exact: true }).selectOption(value);
    const [issue] = await Promise.all([posted(page, "/api/booth/claims"), confirm.tap()]);
    assert.equal(issue.status(), 201);
    intent(issue.request(), f, { boothId: f.booths.wheel, code, reward });
    assert.equal((await issue.json() as StationMutationResponse<BoothClaimReceipt>).data.rewardKind, kind);
    await page.getByText("Prize claim recorded. Send the guest to the prize desk; do not hand out the reward here.", { exact: true }).waitFor();
    await btn(page, "Find another ticket").tap();
  }
  await signOut(page);
}

async function browserPayout(browser: Browser, db: SQL, f: StationsFixture) {
  const page = await phone(browser, "deskA", "prize-desk", 320);
  const code = stationSales.phoneWinner.code;
  await find(page, code);
  const card = page.getByRole("article", { name: `Claim ${code}` });
  await card.getByText("Pending claim", { exact: true }).waitFor();
  const action = card.getByRole("button", { name: "Confirm prize payout" });
  assert.ok(await action.isDisabled(), "no batch selected");
  const [{ display_code: expected }] = await db`
    SELECT display_code FROM carnival.tickets WHERE org_id=${f.org.north} AND batch_id=${f.northBatches.SPARE}
    AND status='available' ORDER BY serial_number LIMIT 1
  `;
  await card.getByRole("combobox", { name: `Printed batch for ${code}` }).selectOption(f.northBatches.SPARE);
  const [response] = await Promise.all([posted(page, "/api/prize-desk/payouts"), action.tap()]);
  assert.equal(response.status(), 200);
  intent(response.request(), f, { code, batchId: f.northBatches.SPARE });
  const wire = await response.json() as StationMutationResponse<PrizePayoutReceipt>;
  assert.deepEqual([wire.data.bonusCode, wire.replayed], [expected, false]);
  await page.getByText(`Hand out only the printed ticket marked ${expected}.`, { exact: true }).waitFor();
  await fit(page);
  await btn(page, "Find another claim").tap();
  const food = stationSales.phoneVoucher.code;
  await find(page, food);
  const [voucher] = await Promise.all([posted(page, "/api/prize-desk/payouts"), btn(page, "Authorize food voucher").tap()]);
  assert.equal(voucher.status(), 200);
  intent(voucher.request(), f, { code: food });
  await page.getByText("Food authorization recorded. Do not hand over food here; the kitchen confirms delivery.", { exact: true }).waitFor();
  await signOut(page);
}

async function prep(page: Page, code: string) {
  for (const label of ["Start preparing", "Mark ready"]) {
    const [res] = await Promise.all([posted(page, "/api/kitchen/transitions"), btn(page, `${label} ${code}`).tap()]);
    assert.equal(res.status(), 200);
    await page.getByText("Preparation recorded. Do not hand over food until delivery is confirmed.", { exact: true }).waitFor();
    await btn(page, "Return to board").tap();
  }
}

async function lostDelivery(page: Page, db: SQL, f: StationsFixture) {
  const code = stationSales.phoneKitchen.code;
  await find(page, code, "Printed ticket code (optional)");
  await prep(page, code);
  const button = btn(page, `Confirm delivery ${code}`);
  const graph = await stationGraph(db, f.org.north, code);
  const expected = { orderId: graph.orders[0].id, expectedStatus: "ready", nextStatus: "delivered" };
  const saved = Promise.withResolvers<{ data: KitchenTransitionReceipt; key: string }>();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/kitchen/transitions", async (route) => {
    try {
      const response = await route.fetch({ maxRetries: 0 });
      assert.equal(response.status(), 200);
      const { data, replayed } = await response.json() as StationMutationResponse<KitchenTransitionReceipt>;
      assert.equal(replayed, false);
      saved.resolve({ data, key: intent(route.request(), f, expected) });
      await release.promise;
    } catch (error) {
      saved.reject(error);
    } finally {
      await route.abort("failed"); // Real commit above; browser never gets the success.
    }
  }, { times: 1 });
  let original: Awaited<typeof saved.promise>;
  try {
    await button.tap();
    original = await saved.promise;
    assert.equal(original.data.code, code);
    assert.equal(await page.getByText(/^Hand over the confirmed order/).count(), 0);
  } finally {
    release.resolve();
  }
  const alert = page.getByRole("main").getByRole("alert").filter({
    has: page.getByText("Outcome unconfirmed", { exact: true }),
  });
  await alert.getByText("Outcome unconfirmed", { exact: true }).waitFor();
  await alert.getByText(/Do not accept or hand over anything/).waitFor();
  const [replay] = await Promise.all([posted(page, "/api/kitchen/transitions"), btn(page, "Retry same request").tap()]);
  assert.equal(replay.status(), 200);
  assert.equal(intent(replay.request(), f, expected), original.key);
  assert.deepEqual(await replay.json(), { data: original.data, replayed: true });
  await page.getByRole("heading", { name: "Action already recorded" }).waitFor();
  await page.getByText(/This is a historical receipt. Do not hand over food again/).waitFor();
  assert.equal(await page.getByText(/^Hand over the confirmed order/).count(), 0);
  const after = await stationGraph(db, f.org.north, code);
  assert.equal(after.orders[0].status, "delivered");
  assert.equal(after.events.filter((e: { event_type: string }) => e.event_type === "redeemed").length, 1);
  assert.equal((await stationReceipts(db, f.org.north, original.key)).length, 1);
}

export async function stationBrowserGate(db: SQL, f: StationsFixture) {
  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  try {
    await browserRing(browser, f);
    await browserClaims(browser, f);
    const page = await phone(browser, "kitchenA", "kitchen");
    const code = stationSales.phoneVoucher.code;
    await find(page, code, "Printed ticket code (optional)");
    await prep(page, code);
    const delivery = btn(page, `Confirm delivery ${code}`);
    await delivery.waitFor();
    assert.ok(await delivery.isDisabled(), "unapproved voucher allowed phone delivery");
    await page.getByText("Do not deliver until the prize desk authorizes this voucher.", { exact: true }).waitFor();
    await browserPayout(browser, db, f);
    await btn(page, "Refresh now").tap();
    const [confirmed] = await Promise.all([posted(page, "/api/kitchen/transitions"), delivery.tap()]);
    assert.equal(confirmed.status(), 200);
    const data = await confirmed.json() as StationMutationResponse<KitchenTransitionReceipt>;
    assert.deepEqual([data.data.code, data.data.status, data.replayed], [code, "delivered", false]);
    await page.getByText("Hand over the confirmed order: 1 × North Popcorn.", { exact: true }).waitFor();
    await btn(page, "Return to board").tap();
    await page.getByRole("article", { name: `Order ${code}` }).getByText("Delivered", { exact: true }).waitFor();
    await lostDelivery(page, db, f);
    await fit(page);
    await signOut(page);
    await page.goto("/kitchen");
    await page.waitForURL("/sign-in");
  } finally {
    await browser.close();
  }
}
