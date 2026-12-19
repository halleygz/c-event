import { activeField, AdminHeading, boothOptions, readable, StateBadge } from "@/components/admin-cards";
import { AdminForm, type Field } from "@/components/admin-form";
import { adminCatalog, catalogCategories, type Booth, type CatalogItem } from "@/server/admin-inventory";
import { formatCents } from "@/server/admin-reports";
import { adminPage } from "@/server/page-access";

function fields(booths: Booth[], item?: CatalogItem): Field[] {
  return [
    { name: "name", label: "Item name", required: true, maxLength: 120, value: item?.name },
    { name: "boothId", label: "Booth", type: "select", required: true, value: item?.boothId,
      options: boothOptions(booths, item?.boothId) },
    { name: "category", label: "Category", type: "select", value: item?.category ?? "game_entry",
      options: catalogCategories.map((value) => ({ value, label: readable(value) })) },
    { name: "priceCents", label: "Price (cents)", type: "number", required: true, min: 0, max: 2_147_483_647, value: item?.priceCents ?? 0 },
    activeField(item?.active ?? true),
  ];
}

export default async function CatalogPage() {
  const { orgId, rows, booths } = await adminPage(adminCatalog);
  return (
    <>
      <AdminHeading title="Catalog">Change current prices without changing recorded cash sales. Deactivate items that are no longer offered; referenced items cannot move to another booth.</AdminHeading>
      <section className="panel" aria-labelledby="create-item">
        <h2 id="create-item">Create a catalog item</h2>
        {booths.some((booth) => booth.active)
          ? <AdminForm name="Create a catalog item" resource="catalog" orgId={orgId} fields={fields(booths)} submit="Create item" reset />
          : <p className="muted">Create or reactivate a booth before adding catalog items.</p>}
      </section>
      <section aria-labelledby="catalog-list">
        <h2 id="catalog-list">Event catalog</h2>
        {!rows.length && <p className="empty">No catalog items yet.</p>}
        <ul className="record-list">
          {rows.map((item) => <li className="panel" key={item.id}>
            <div className="record-heading"><h3>{item.name}</h3><StateBadge active={item.active} /></div>
            <p className="muted">{item.boothName} · {readable(item.category)} · {formatCents(item.priceCents)}</p>
            <details><summary>Edit {item.name}</summary>
              <AdminForm name={`Edit ${item.name}`} target={[item.id]} resource="catalog" orgId={orgId} fields={fields(booths, item)} submit="Save item" />
            </details>
          </li>)}
        </ul>
      </section>
    </>
  );
}
