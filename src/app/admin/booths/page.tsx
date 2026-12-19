import { AdminHeading, activeField, readable, StateBadge } from "@/components/admin-cards";
import { AdminForm, type Field } from "@/components/admin-form";
import { adminBooths, boothTypes, type Booth } from "@/server/admin-inventory";
import { adminPage } from "@/server/page-access";

function fields(booth?: Booth): Field[] {
  return [
    { name: "name", label: "Booth name", required: true, maxLength: 120, value: booth?.name },
    { name: "type", label: "Booth type", type: "select", value: booth?.type ?? "game",
      options: boothTypes.map((value) => ({ value, label: readable(value) })) },
    { name: "hasPrizes", label: "Prize-enabled", type: "checkbox", value: booth?.hasPrizes },
    activeField(booth?.active ?? true),
  ];
}

export default async function BoothsPage() {
  const { orgId, rows } = await adminPage(adminBooths);
  return (
    <>
      <AdminHeading title="Booths">Deactivate a booth to block its use without removing ticket history. Staff assigned to an inactive booth lose operational access until it is reactivated or they are reassigned.</AdminHeading>
      <section className="panel" aria-labelledby="create-booth">
        <h2 id="create-booth">Create a booth</h2>
        <AdminForm name="Create a booth" resource="booths" orgId={orgId} fields={fields()} submit="Create booth" reset />
      </section>
      <section aria-labelledby="booth-list">
        <h2 id="booth-list">Event booths</h2>
        {!rows.length && <p className="empty">No booths yet.</p>}
        <ul className="record-list">
          {rows.map((booth) => <li className="panel" key={booth.id}>
            <div className="record-heading"><h3>{booth.name}</h3><StateBadge active={booth.active} /></div>
            <p className="muted">{readable(booth.type)} · {booth.hasPrizes ? "Prize-enabled" : "No prizes"}</p>
            <details><summary>Edit {booth.name}</summary>
              <AdminForm name={`Edit ${booth.name}`} target={[booth.id]} resource="booths" orgId={orgId} fields={fields(booth)} submit="Save booth" />
            </details>
          </li>)}
        </ul>
      </section>
    </>
  );
}
