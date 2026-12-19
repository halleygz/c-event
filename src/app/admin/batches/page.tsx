import { AdminHeading } from "@/components/admin-cards";
import { AdminForm, type Field } from "@/components/admin-form";
import { adminBatches } from "@/server/admin-inventory";
import { adminPage } from "@/server/page-access";

function formatSerial(prefix: string, serial: number) {
  return `${prefix ? `${prefix}-` : ""}${String(serial).padStart(4, "0")}`;
}

const description: Field = { name: "description", label: "Description", type: "textarea", maxLength: 500, nullable: true };

export default async function BatchesPage() {
  const { orgId, rows } = await adminPage(adminBatches);
  return (
    <>
      <AdminHeading title="Ticket batches">Seed the exact serials printed on physical tickets. The prefix and range cannot be changed after creation. Retiring a batch permanently voids only unsold tickets.</AdminHeading>
      <section className="panel" aria-labelledby="create-batch">
        <h2 id="create-batch">Create a ticket batch</h2>
        <AdminForm name="Create a ticket batch" resource="batches" orgId={orgId} submit="Seed batch" reset fields={[
          { name: "prefix", label: "Printed prefix", maxLength: 12, pattern: "[A-Za-z0-9]*", hint: "Leave blank for serial-only tickets. Example: A uses A-0001." },
          { name: "startSerial", label: "Start serial", type: "number", required: true, min: 1, max: 999_999_999 },
          { name: "endSerial", label: "End serial", type: "number", required: true, min: 1, max: 999_999_999 },
          description,
        ]} />
      </section>
      <section aria-labelledby="batch-list">
        <h2 id="batch-list">Printed inventory</h2>
        {!rows.length && <p className="empty">No batches yet.</p>}
        <ul className="record-list">
          {rows.map((batch) => {
            const range = `${formatSerial(batch.prefix, batch.startSerial)} to ${formatSerial(batch.prefix, batch.endSerial)}`;
            return <li className="panel" key={batch.id}>
              <div className="record-heading"><h3>{range}</h3><span className="badge">{batch.availableCount} available</span></div>
              <p className="muted">{batch.description || "No description"}</p>
              <details><summary>Edit description</summary>
                <AdminForm name={`Edit batch ${range}`} target={[batch.id]} resource="batches" orgId={orgId}
                  fields={[{ ...description, value: batch.description }]} submit="Save description" />
              </details>
              {batch.availableCount > 0 && <details><summary>Retire unsold tickets</summary>
                <p className="warning">This cannot be undone. Sold or issued tickets are not changed.</p>
                <AdminForm name={`Retire batch ${range}`} target={[batch.id, "retire"]} resource="batches" orgId={orgId}
                  fields={[{ name: "reason", label: "Retirement reason", required: true, maxLength: 500 }]}
                  submit="Confirm retirement" danger />
              </details>}
            </li>;
          })}
        </ul>
      </section>
    </>
  );
}
