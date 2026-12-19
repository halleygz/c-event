import Link from "next/link";
import { ZodError } from "zod";
import { AdminHeading, readable } from "@/components/admin-cards";
import { Pagination, readSearch, ReportControls, utcDate, type Search } from "@/components/report-controls";
import { readAudit } from "@/server/admin-reports";
import { adminPage } from "@/server/page-access";

const path = "/admin/audit";

export default async function AuditPage({ searchParams }: { searchParams: Promise<Search> }) {
  const input = readSearch(await searchParams);
  const report = await adminPage((headers) => readAudit(headers, input)).catch((error: unknown) => {
    if (error instanceof ZodError) return null;
    throw error;
  });
  return <>
    <AdminHeading title="Ticket audit">Find the immutable ticket event trail by printed code, numeric serial, or buyer name. Audit rows use the ticket’s recorded buyer and the actor’s display name.</AdminHeading>
    {!report ? <p className="error" role="alert">Invalid report filters. <Link href={path}>Reset filters</Link></p> : <>
      <ReportControls path={path} filter={report.filter} options={[["newest", "Newest events first"], ["oldest", "Oldest events first"]]} />
      <h2>Matching events <span className="count">{report.totalRows}</span></h2>
      {report.events.length ? <div className="table-region" role="region" aria-label="Ticket event results" tabIndex={0}>
        <table>
          <caption className="sr-only">Matching ticket events</caption>
          <thead><tr><th scope="col">Ticket</th><th scope="col">Buyer</th><th scope="col">Event</th><th scope="col">Actor / booth</th>
            <th scope="col">Time / ID</th><th scope="col">Details</th></tr></thead>
          <tbody>{report.events.map((event) => <tr key={event.eventId}>
            <th scope="row">{event.code}</th><td>{event.buyer ?? "—"}</td><td>{readable(event.eventType)}</td>
            <td>{event.actorName}<small>{event.booth ?? "—"}</small></td>
            <td>{utcDate(event.createdAt)}<small>#{event.eventId}</small></td>
            <td>{Object.keys(event.metadata).length > 0
              ? <details><summary>Event details</summary><pre>{JSON.stringify(event.metadata, null, 2)}</pre></details> : "—"}</td>
          </tr>)}</tbody>
        </table>
      </div> : <p className="empty">No events on this page.</p>}
      <Pagination path={path} filter={report.filter} totalRows={report.totalRows} />
    </>}
  </>;
}
