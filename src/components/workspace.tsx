import Link from "next/link";
import { SignOutButton } from "./account-controls";

export const operatorRoleLabels = {
  admin: "Administrator", seller: "Ticket seller", booth_staff: "Booth staff",
  prize_desk: "Prize desk", kitchen: "Kitchen", owner: "Event owner", member: "Member",
} as const;

export const adminLinks = [
  { href: "/admin/booths", label: "Booths", description: "Set up destinations, games, food service, and prize-enabled booths." },
  { href: "/admin/catalog", label: "Catalog", description: "Manage menu items, prizes, entry items, and current prices." },
  { href: "/admin/staff", label: "Staff", description: "Add accounts and manage event roles, booth assignments, and access." },
  { href: "/admin/batches", label: "Ticket batches", description: "Seed and retire printed inventory without changing serials." },
  { href: "/admin/audit", label: "Ticket audit", description: "Search the event trail by serial or buyer." },
  { href: "/admin/sales", label: "Sales", description: "View sold tickets, revenue, and export sales to CSV." },
  { href: "/admin/reconciliation", label: "Reconciliation", description: "Review cash, prize, redemption and void totals. Export CSV or PDF." },
];

export function Brand() {
  return <Link href="/" className="brand"><span className="brand-mark" aria-hidden="true">✦</span> Carnival Operations</Link>;
}

export function WorkspaceHeader({ event, switching = true }: { event?: string; switching?: boolean }) {
  return (
    <header className="app-header">
      <div className="header-inner">
        <div><Brand />{event && <p className="active-event">{event}</p>}</div>
        <div className="header-actions">
          {switching && <Link href="/organizations" className="quiet">Switch organization</Link>}
          <SignOutButton />
        </div>
      </div>
    </header>
  );
}
