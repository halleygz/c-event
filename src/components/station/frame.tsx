import Link from "next/link";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { WorkspaceHeader } from "@/components/workspace";
import { OperationalSync } from "@/components/sync/provider";
import { workspace } from "@/server/page-access";
import type { OperationalRole } from "@/server/authorization";
import styles from "./station.module.css";

export async function StationFrame({ role, title, description, children }: {
  role: OperationalRole;
  title: string;
  description: string;
  children: (actor: { orgId: string; userId: string; boothId: string | null; role: OperationalRole }) => ReactNode;
}) {
  const actor = await workspace(false);
  if (actor.role !== role && actor.role !== "admin") redirect("/operator");
  return (
    <>
      <WorkspaceHeader event={actor.orgName} />
      <OperationalSync key={`${actor.orgId}:${actor.userId}`} scope={{ orgId: actor.orgId, userId: actor.userId }}>
        <main id="main" className={styles.station}>
        <div className={styles.heading}>
          <div><p className={styles.eyebrow}>Event operations</p><h1>{title}</h1><p className={styles.muted}>{description}</p></div>
          <Link href="/operator" className={styles.back}>Operator workspace</Link>
        </div>
        {children(actor)}
        </main>
      </OperationalSync>
    </>
  );
}
