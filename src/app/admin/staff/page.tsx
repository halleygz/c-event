import { activeField, AdminHeading, boothOptions, readable, StateBadge } from "@/components/admin-cards";
import { AdminForm, type Field } from "@/components/admin-form";
import { operatorRoleLabels } from "@/components/workspace";
import type { Booth } from "@/server/admin-inventory";
import { adminStaff } from "@/server/admin-staff";
import { roles } from "@/server/authorization";
import { adminPage } from "@/server/page-access";

function label(role: string): string {
  return operatorRoleLabels[role as keyof typeof operatorRoleLabels] ?? readable(role);
}

function fields(booths: Booth[], owner: boolean, role = "seller", boothId: string | null = null): Field[] {
  const options = roles.filter((value) => value !== "admin" || owner).map((value) => ({ value: value as string, label: label(value) }));
  if (!options.some(({ value }) => value === role)) options.unshift({ value: "", label: "Choose an operational role" });
  return [
    { name: "role", label: "Role", type: "select", required: true, value: options.some(({ value }) => value === role) ? role : "", options },
    { name: "boothId", label: "Assigned booth", type: "select", nullable: true, value: boothId,
      options: boothOptions(booths, boothId, true), hint: "An empty assignment does not restrict a role to a booth. Administrators are always event-wide." },
  ];
}

const email: Field = { name: "email", label: "Email", type: "email", required: true, maxLength: 254 };

export default async function StaffPage() {
  const { orgId, rows, booths, canManageAdmins } = await adminPage(adminStaff);
  const assignment = fields(booths, canManageAdmins);
  return (
    <>
      <AdminHeading title="Staff and assignments">Manage access for this event only. Deactivation keeps the membership and its history. Only the event owner can manage other administrators; owner and self edits are blocked.</AdminHeading>
      <div className="setup-grid">
        <section className="panel" aria-labelledby="existing-account">
          <h2 id="existing-account">Add an existing account</h2>
          <p className="muted">Use the exact email. Password and profile details do not change.</p>
          <AdminForm name="Add an existing account" resource="staff" orgId={orgId} fixed={{ mode: "existing" }}
            fields={[email, ...assignment]} submit="Add existing account" reset />
        </section>
        <section className="panel" aria-labelledby="provision-account">
          <h2 id="provision-account">Provision a new account</h2>
          <p className="muted">Share the initial password privately with the new staff member. No email is sent.</p>
          <AdminForm name="Provision a new account" resource="staff" orgId={orgId} fixed={{ mode: "provision" }}
            fields={[
              { name: "name", label: "Full name", required: true, maxLength: 120 }, email,
              { name: "password", label: "Initial password", type: "password", required: true, minLength: 12, maxLength: 128 },
              ...assignment,
            ]} submit="Provision account" reset />
        </section>
      </div>
      <section aria-labelledby="staff-list">
        <h2 id="staff-list">Event members</h2>
        <ul className="record-list">
          {rows.map((staff) => <li className="panel" key={staff.id}>
            <div className="record-heading"><h3>{staff.name}</h3><StateBadge active={staff.active} /></div>
            <p className="muted">{staff.email} · {label(staff.role)} · {booths.find((booth) => booth.id === staff.boothId)?.name ?? "No booth assignment"}
              {!staff.hasProfile && " · No operational profile"}</p>
            {staff.editable ? <details><summary>Edit {staff.name}</summary>
              <AdminForm name={`Edit ${staff.name}`} target={[staff.id]} resource="staff" orgId={orgId}
                fields={[...fields(booths, canManageAdmins, staff.role, staff.boothId), activeField(staff.active)]} submit="Save staff member" />
            </details> : <small>Protected membership</small>}
          </li>)}
        </ul>
      </section>
    </>
  );
}
