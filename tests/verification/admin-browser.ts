import assert from "node:assert/strict";
import { type SQL } from "bun";
import { chromium, type Locator, type Page } from "playwright";
import { csvCells, pdfText } from "./admin-exports";
import { adminActors, adminPassword, fixtureOrgs, history } from "./admin-fixture";
import { adminOrigin } from "./isolated";

async function submit(form: Locator, button: string) {
  await form.getByRole("button", { name: button, exact: true }).click();
  await form.getByRole("status").waitFor();
}

function form(page: Page, name: string) {
  return page.getByRole("form", { name, exact: true });
}

async function heading(page: Page, name: string) {
  await page.getByRole("heading", { name, exact: true }).first().waitFor();
}

async function login(page: Page, password: string, status: number) {
  await form(page, "Sign in").getByLabel("Email").fill(adminActors.switcher.email);
  await form(page, "Sign in").getByLabel("Password").fill(password);
  for (let attempt = 0; attempt < 2; attempt++) {
    const [res] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === "/api/auth/sign-in/email" && r.request().method() === "POST"),
      form(page, "Sign in").getByRole("button", { name: "Sign in", exact: true }).click(),
    ]);
    if (res.status() === 429 && attempt === 0) {
      const retry = Number(await res.headerValue("X-Retry-After"));
      assert.ok(retry > 0 && retry <= 10, "unexpected Better Auth retry interval");
      await Bun.sleep(retry * 1000 + 100);
      continue;
    }
    assert.equal(res.status(), status, "browser sign-in response");
    return;
  }
}

async function selectOrg(page: Page, org: "north" | "south") {
  await heading(page, "Select an organization");
  await page.getByRole("button", { name: `Select ${fixtureOrgs[org].name}`, exact: true }).click();
  await page.waitForURL("/operator");
  await heading(page, "Operator workspace");
  await page.getByRole("banner").getByText(fixtureOrgs[org].name, { exact: true }).waitFor();
}

async function navigateAdmin(page: Page, label: string, title: string) {
  await page.getByRole("navigation", { name: "Administration" }).getByRole("link", { name: label, exact: true }).click();
  await heading(page, title);
}

async function browserWrites(page: Page, db: SQL, org: string) {
  await navigateAdmin(page, "Booths", "Booths");
  const newBooth = form(page, "Create a booth");
  await newBooth.getByLabel("Booth name").fill("Browser Booth");
  await newBooth.getByLabel("Booth type").selectOption("food");
  await submit(newBooth, "Create booth");
  await heading(page, "Browser Booth");
  await page.getByText("Edit Browser Booth", { exact: true }).click();
  const boothEdit = form(page, "Edit Browser Booth");
  await boothEdit.getByLabel("Prize-enabled").check();
  await submit(boothEdit, "Save booth");

  await navigateAdmin(page, "Catalog", "Catalog");
  const newItem = form(page, "Create a catalog item");
  await newItem.getByLabel("Item name").fill("Browser Chai");
  await newItem.getByLabel("Booth", { exact: true }).selectOption({ label: "Browser Booth" });
  await newItem.getByLabel("Category").selectOption("drink");
  await newItem.getByLabel("Price (cents)").fill("450");
  await submit(newItem, "Create item");
  await heading(page, "Browser Chai");
  await page.getByText("Edit Browser Chai", { exact: true }).click();
  const itemEdit = form(page, "Edit Browser Chai");
  await itemEdit.getByLabel("Price (cents)").fill("525");
  await submit(itemEdit, "Save item");

  await navigateAdmin(page, "Staff", "Staff and assignments");
  const staff = form(page, "Provision a new account");
  await staff.getByLabel("Full name").fill("Browser Volunteer");
  await staff.getByLabel("Email").fill("browser-staff@phase2.example.test");
  await staff.getByLabel("Initial password").fill(adminPassword);
  await staff.getByLabel("Role").selectOption("kitchen");
  await staff.getByLabel("Assigned booth").selectOption({ label: "Browser Booth" });
  await submit(staff, "Provision account");
  await heading(page, "Browser Volunteer");
  await page.getByText("Edit Browser Volunteer", { exact: true }).click();
  const staffEdit = form(page, "Edit Browser Volunteer");
  await staffEdit.getByLabel("Active").uncheck();
  await submit(staffEdit, "Save staff member");

  await navigateAdmin(page, "Ticket batches", "Ticket batches");
  const batch = form(page, "Create a ticket batch");
  await batch.getByLabel("Printed prefix").fill("UI");
  await batch.getByLabel("Start serial").fill("1");
  await batch.getByLabel("End serial").fill("3");
  await batch.getByLabel("Description").fill("Browser fixture");
  await submit(batch, "Seed batch");
  const range = "UI-0001 to UI-0003";
  await heading(page, range);
  const card = page.locator("li").filter({ has: page.getByRole("heading", { name: range, exact: true }) });
  await card.getByText("Edit description", { exact: true }).click();
  const editBatch = form(page, `Edit batch ${range}`);
  await editBatch.getByLabel("Description").fill("Browser edited stock");
  await submit(editBatch, "Save description");
  await card.getByText("Retire unsold tickets", { exact: true }).click();
  const retirement = form(page, `Retire batch ${range}`);
  await retirement.getByLabel("Retirement reason").fill("Browser retirement");
  await retirement.getByRole("button", { name: "Confirm retirement", exact: true }).click();
  // The action can remove its own form on refresh. Observe refreshed state.
  await card.getByText("0 available", { exact: true }).waitFor();

  const [state] = await db`
    SELECT
      (SELECT has_prizes FROM carnival.booths WHERE org_id=${org} AND name='Browser Booth') AS prizes,
      (SELECT price_cents FROM carnival.catalog_items WHERE org_id=${org} AND name='Browser Chai') AS price,
      (SELECT p.active FROM carnival.staff_profiles p JOIN neon_auth."user" u ON u.id=p.user_id
       WHERE p.org_id=${org} AND u.email='browser-staff@phase2.example.test') AS staff,
      (SELECT b.description FROM carnival.ticket_batches b WHERE b.org_id=${org} AND b.prefix='UI') AS description,
      (SELECT count(*)::int FROM carnival.tickets WHERE org_id=${org} AND prefix='UI' AND status='voided') AS voided,
      (SELECT count(*)::int FROM carnival.ticket_events e JOIN carnival.tickets t ON t.org_id=e.org_id AND t.id=e.ticket_id
       WHERE t.org_id=${org} AND t.prefix='UI') AS audit
  `;
  assert.deepEqual({ ...state }, {
    prizes: true, price: 525, staff: false, description: "Browser edited stock", voided: 3, audit: 6,
  });
}

async function browserReports(page: Page) {
  await navigateAdmin(page, "Ticket audit", "Ticket audit");
  const audit = form(page, "Filter report");
  await audit.getByRole("searchbox", { name: "Serial or buyer" }).fill("100%_tea");
  await audit.getByRole("button", { name: "Search" }).click();
  await page.waitForURL((url) => url.pathname === "/admin/audit" && url.searchParams.get("q") === "100%_tea");
  const table = page.getByRole("table", { name: "Matching ticket events" });
  await table.getByRole("rowheader", { name: "HIST-0003", exact: true }).first().waitFor();
  assert.equal(await table.getByRole("rowheader", { name: "HIST-0003", exact: true }).count(), 5);
  assert.equal(await table.getByText(history.otherTenantMarker, { exact: false }).count(), 0);

  await navigateAdmin(page, "Reconciliation", "Reconciliation");
  const filters = form(page, "Filter report");
  await filters.getByRole("searchbox", { name: "Serial or buyer" }).fill("HIST");
  await filters.getByRole("button", { name: "Search", exact: true }).click();
  await page.waitForURL((url) => url.pathname === "/admin/reconciliation" && url.searchParams.get("q") === "HIST");
  const summary = page.getByLabel("Reconciliation totals");
  for (const [label, expected] of [["Cash tickets sold", "4"], ["Prize tickets issued", "1"], ["Voided tickets", "2"],
    ["Redeemed tickets", "1"], ["Gross cash", "23.25"], ["Cash refunds", "2.50"], ["Net cash", "20.75"]]) {
    const metric = summary.locator("div").filter({ has: page.getByText(label, { exact: true }) });
    assert.equal(await metric.locator("dd").textContent(), expected, `browser summary ${label}`);
  }
  for (const format of ["CSV", "PDF"]) {
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("link", { name: `Export ${format}`, exact: true }).click(),
    ]);
    assert.equal(download.suggestedFilename(), `carnival-reconciliation.${format.toLowerCase()}`);
    const file = Bun.file(await download.path());
    if (format === "CSV") {
      const rows = csvCells(await file.text());
      assert.equal(rows[1][rows[0].indexOf("net_cash_cents")], "2075");
      assert.equal(rows.length, 10, "filtered browser CSV contains exactly 8 tickets");
      assert.ok(rows.slice(2).every((row) => row[rows[0].indexOf("code")].startsWith(history.prefix)));
    } else {
      const extracted = await pdfText(new Uint8Array(await file.arrayBuffer()));
      assert.ok(extracted.includes("Search: HIST | Sort: serial"));
      assert.ok(extracted.includes("Net cash: 20.75"));
    }
  }
}

export async function browserAdminGate(db: SQL, org: string) {
  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({ baseURL: adminOrigin, acceptDownloads: true });
    page.setDefaultTimeout(10_000);
    await page.goto("/admin/reconciliation", { waitUntil: "networkidle" });
    await page.waitForURL("/sign-in");
    await heading(page, "Sign in");
    await login(page, "wrong-browser-test-password", 401);
    await form(page, "Sign in").getByRole("alert").waitFor();
    await login(page, adminPassword, 200);
    await page.waitForURL("/organizations");
    await selectOrg(page, "north");
    await page.getByRole("link", { name: "Open administration" }).click();
    await page.getByRole("navigation", { name: "Administration" }).waitFor();

    await browserWrites(page, db, org);
    await browserReports(page);

    await page.getByRole("link", { name: "Switch organization" }).click();
    await selectOrg(page, "south");
    assert.equal(await page.getByRole("link", { name: "Open administration" }).count(), 0);
    await page.goto("/admin/staff");
    await page.waitForURL("/operator");
    await heading(page, "Operator workspace");
    await page.getByText(/· Ticket seller$/).waitFor();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.waitForURL("/sign-in");
    await page.goto("/admin");
    await page.waitForURL("/sign-in");
  } finally {
    await browser.close();
  }
}
