import Link from "next/link";
import type { ReactNode } from "react";
import { adminLinks, WorkspaceHeader } from "@/components/workspace";
import { workspace } from "@/server/page-access";
import { OperationalSync } from "@/components/sync/provider";

export default async function AdminLayout({ children }: { children: ReactNode }) {
  const actor = await workspace(true);
  return (
    <>
      <WorkspaceHeader event={actor.orgName} />
      <OperationalSync key={`${actor.orgId}:${actor.userId}`} scope={{ orgId: actor.orgId, userId: actor.userId }}>
      <nav className="admin-nav" aria-label="Administration">
        <div>
          <Link href="/admin">Overview</Link>
          {adminLinks.map(({ href, label }) => <Link key={href} href={href}>{label}</Link>)}
          <Link href="/operator">Operator workspace</Link>
        </div>
      </nav>
      <main id="main">{children}</main>
      </OperationalSync>
    </>
  );
}
