import Link from "next/link";
import { adminLinks } from "@/components/workspace";
import { workspace } from "@/server/page-access";

export default async function Admin() {
  const actor = await workspace(true);
  return (
    <>
      <p className="eyebrow">Event control</p>
      <h1>Administration</h1>
      <p className="muted">Manage setup and review ticket activity for {actor.orgName}.</p>
      <ul className="dashboard-grid">
        {adminLinks.map(({ href, label, description }) => (
          <li key={href}><Link href={href} className="panel dashboard-link"><strong>{label}</strong><span>{description}</span></Link></li>
        ))}
      </ul>
    </>
  );
}
