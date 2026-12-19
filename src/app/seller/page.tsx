import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { WorkspaceHeader } from "@/components/workspace";
import { OperationalSync } from "@/components/sync/provider";
import { workspace } from "@/server/page-access";
import { SellerScreen } from "./seller-screen";
import styles from "./seller.module.css";

export const metadata: Metadata = { title: "Ticket Seller | Carnival Operations" };

export default async function SellerPage() {
  const actor = await workspace(false);
  if (actor.role !== "seller" && actor.role !== "admin") redirect("/operator");

  return (
    <>
      <WorkspaceHeader event={actor.orgName} />
      <OperationalSync key={`${actor.orgId}:${actor.userId}`} scope={{ orgId: actor.orgId, userId: actor.userId }}>
        <main id="main" className={styles.station}>
        <div className={styles.stationHeading}>
          <div>
            <p className={styles.eyebrow}>Cash &amp; tickets</p>
            <h1>Ticket Seller</h1>
            <p className={styles.subtle}>Sell printed tickets and resolve ticket disputes.</p>
          </div>
          <Link href="/operator" className={styles.backLink}>Operator workspace</Link>
        </div>
        <SellerScreen key={`${actor.orgId}:${actor.userId}`} orgId={actor.orgId} isAdmin={actor.role === "admin"} />
        </main>
      </OperationalSync>
    </>
  );
}
