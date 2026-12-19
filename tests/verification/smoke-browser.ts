import assert from "node:assert/strict";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { smokeOrigin } from "./isolated";
import { smokeActors, smokeNames, smokeOrgs, smokePassword, type SmokeActor, type SmokeFixture, type SmokeTenant } from "./smoke-fixture";
import { assertSmokeCsv, assertSmokePdf, smokePdfLabels } from "./smoke-online";

export function mobileSmokeContext(browser: Browser, width = 390): Promise<BrowserContext> {
  return browser.newContext({ baseURL: smokeOrigin, viewport: { width, height: 844 }, isMobile: true, hasTouch: true, acceptDownloads: true });
}

export async function loginSmokePage(page: Page, actor: SmokeActor, tenant: SmokeTenant = "north") {
  await page.goto("/sign-in", { waitUntil: "networkidle" });
  const form = page.getByRole("form", { name: "Sign in" });
  await form.getByLabel("Email").fill(smokeActors[actor].email);
  await form.getByLabel("Password").fill(smokePassword);
  for (let attempt = 0; attempt < 2; attempt++) {
    const [response] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === "/api/auth/sign-in/email" && r.request().method() === "POST"),
      form.getByRole("button", { name: "Sign in", exact: true }).tap(),
    ]);
    if (response.status() === 429 && attempt === 0) {
      const delay = Number(await response.headerValue("X-Retry-After"));
      assert.ok(delay > 0 && delay <= 10, "unexpected browser auth retry window");
      await Bun.sleep(delay * 1000 + 100);
    } else {
      assert.equal(response.status(), 200, `browser sign-in ${actor}`);
      break;
    }
  }
  await page.waitForURL("/organizations");
  await page.getByRole("button", { name: `Select ${smokeOrgs[tenant].name}`, exact: true }).tap();
  await page.waitForURL("/operator");
  await page.getByRole("heading", { name: "Operator workspace", exact: true }).waitFor();
}

export async function smokeBrowserReports(f: SmokeFixture) {
  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  try {
    const context = await mobileSmokeContext(browser);
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await loginSmokePage(page, "northOwner");
    await page.getByRole("link", { name: "Open administration", exact: true }).tap();
    await page.getByRole("navigation", { name: "Administration" })
      .getByRole("link", { name: "Reconciliation", exact: true }).tap();
    const filters = page.getByRole("form", { name: "Filter report" });
    await filters.getByRole("searchbox", { name: "Serial or buyer" }).fill("E2E");
    await filters.getByRole("button", { name: "Search", exact: true }).tap();
    await page.waitForURL((url) => url.pathname === "/admin/reconciliation" && url.searchParams.get("q") === "E2E");
    const totals = page.getByLabel("Reconciliation totals");
    for (const [label, expected] of Object.entries(smokePdfLabels)) {
      const metric = totals.locator("div").filter({ has: page.getByText(label, { exact: true }) });
      assert.equal(await metric.locator("dd").textContent(), expected, `phone reconciliation ${label}`);
    }
    assert.equal(await page.getByText(smokeNames.foreignBuyer, { exact: true }).count(), 0);
    for (const type of ["CSV", "PDF"] as const) {
      const [download] = await Promise.all([
        page.waitForEvent("download"), page.getByRole("link", { name: `Export ${type}`, exact: true }).tap(),
      ]);
      assert.equal(download.suggestedFilename(), `carnival-reconciliation.${type.toLowerCase()}`);
      const file = Bun.file(await download.path());
      if (type === "CSV") assertSmokeCsv(await file.text(), f.org.north);
      else await assertSmokePdf(new Uint8Array(await file.arrayBuffer()));
    }
    await page.getByRole("navigation", { name: "Administration" }).getByRole("link", { name: "Ticket audit", exact: true }).tap();
    const audit = page.getByRole("form", { name: "Filter report" });
    await audit.getByRole("searchbox", { name: "Serial or buyer" }).fill("E2E-0004");
    await audit.getByRole("button", { name: "Search", exact: true }).tap();
    await page.waitForURL((url) => url.pathname === "/admin/audit" && url.searchParams.get("q") === "E2E-0004");
    const row = page.getByRole("table", { name: "Matching ticket events" }).getByRole("row").filter({
      has: page.getByRole("cell", { name: "Voided", exact: true }),
    });
    await row.getByText("Event details", { exact: true }).tap();
    await row.getByText(/Smoke: guest returned unused paid ticket/).waitFor();
  } finally {
    await browser.close();
  }
}
