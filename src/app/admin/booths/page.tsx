import { AdminHeading, activeField, readable, StateBadge } from "@/components/admin-cards";
import { AdminForm, type Field } from "@/components/admin-form";
import { adminBooths, boothTypes, type Booth } from "@/server/admin-inventory";
import { adminPage } from "@/server/page-access";

function fields(booth?: Booth): Field[] {
  return [
    { name: "name", label: "Booth name", required: true, maxLength: 120, value: booth?.name },
    { name: "type", label: "Booth type", type: "select", value: booth?.type ?? "game",
      options: boothTypes.map((value) => ({ value, label: readable(value) })) },
    { name: "priceCents", label: "Ticket price (cents)", type: "number", min: 0, max: 2147483647, nullable: true, value: booth?.priceCents, hint: "Set a price before selling tickets for this booth." },
    { name: "hasPrizes", label: "Prize-enabled", type: "checkbox", value: booth?.hasPrizes },
    activeField(booth?.active ?? true),
  ];
}

function rangeFields(rewards: { id: string; name: string; boothName: string }[], booths: Booth[], range?: { minPoints: number; maxPoints: number; rewardCatalogItemId: string | null; rewardBonusBoothId: string | null }): Field[] {
  const prizeName = range?.rewardBonusBoothId ? `Bonus ticket: ${booths.find((booth) => booth.id === range.rewardBonusBoothId)?.name ?? "Unavailable booth"}` : rewards.find((reward) => reward.id === range?.rewardCatalogItemId)?.name;
  return [
    { name: "minPoints", label: "Minimum points", type: "number", min: 0, max: 2147483647, required: true, value: range?.minPoints },
    { name: "maxPoints", label: "Maximum points", type: "number", min: 0, max: 2147483647, required: true, value: range?.maxPoints },
    { name: "prizeName", label: "Prize name", required: true, maxLength: 120, value: prizeName },
  ];
}

export default async function BoothsPage() {
  const { orgId, rows, ranges, rewards } = await adminPage(adminBooths);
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
            {booth.hasPrizes && <div>
              <h4>Point prizes</h4>
              {ranges.filter((range) => range.boothId === booth.id).map((range) => <details key={range.id}><summary>{range.minPoints}–{range.maxPoints}: {(range.rewardBonusBoothId ? `Bonus ticket: ${rows.find((b) => b.id === range.rewardBonusBoothId)?.name ?? "Unavailable booth"}` : rewards.find((reward) => reward.id === range.rewardCatalogItemId)?.name ?? "Unavailable prize")}</summary>
                <AdminForm name={`Edit range ${range.minPoints} to ${range.maxPoints}`} resource="prize-ranges" target={[range.id]} orgId={orgId} fixed={{ boothId: booth.id }} fields={rangeFields(rewards, rows, range)} submit="Save range" />
                <AdminForm name={`Remove range ${range.minPoints} to ${range.maxPoints}`} resource="prize-ranges" target={[range.id]} orgId={orgId} fixed={{ boothId: booth.id, remove: "yes" }} fields={[]} submit="Remove range" danger />
              </details>)}
              <details><summary>Add point prize</summary><AdminForm name={`Add point prize for ${booth.name}`} resource="prize-ranges" orgId={orgId} fixed={{ boothId: booth.id }} fields={rangeFields(rewards, rows)} submit="Add range" reset /></details>
            </div>}
            <details><summary>Edit {booth.name}</summary>
              <AdminForm name={`Edit ${booth.name}`} target={[booth.id]} resource="booths" orgId={orgId} fields={fields(booth)} submit="Save booth" />
            </details>
          </li>)}
        </ul>
      </section>
    </>
  );
}
