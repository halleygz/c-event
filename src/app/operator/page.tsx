import Link from "next/link";
import { operatorRoleLabels, WorkspaceHeader } from "@/components/workspace";
import { workspace } from "@/server/page-access";
import { OperationalSync } from "@/components/sync/provider";

export default async function Operator() {
  const actor = await workspace(false);
  return (
    <>
      <WorkspaceHeader event={actor.orgName} />
      <OperationalSync key={`${actor.orgId}:${actor.userId}`} scope={{ orgId: actor.orgId, userId: actor.userId }}>
        <main id="main">
        <p className="eyebrow">Active event</p>
        <h1>Operator workspace</h1>
        <section className="panel">
          <h2>{actor.orgName}</h2>
          <p>Signed in as <strong>{actor.name}</strong> · {operatorRoleLabels[actor.role]}</p>
          <div className="actions">
            {(actor.role === "admin" || actor.role === "seller") && <Link className="button" href="/seller">Open ticket seller</Link>}
            {(actor.role === "admin" || actor.role === "booth_staff") && <Link className="button" href="/booth">Open booth check-in</Link>}
            {(actor.role === "admin" || actor.role === "prize_desk") && <Link className="button" href="/prize-desk">Open prize desk</Link>}
            {(actor.role === "admin" || actor.role === "kitchen") && <Link className="button" href="/kitchen">Open kitchen board</Link>}
            {actor.role === "admin" && <Link className="button secondary" href="/admin">Open administration</Link>}
          </div>
        </section>
        </main>
      </OperationalSync>
    </>
  );
}
