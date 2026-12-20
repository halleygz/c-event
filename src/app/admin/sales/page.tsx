import Link from "next/link";
import { ZodError } from "zod";
import { AdminHeading, readable } from "@/components/admin-cards";
import { Pagination, readSearch, ReportControls, utcDate, type Search } from "@/components/report-controls";
import { formatCents, readReconciliation } from "@/server/admin-reports";
import { adminPage } from "@/server/page-access";

const path = "/admin/sales";

export default async function SalesPage({ searchParams }: { searchParams: Promise<Search> }) {
  const input = readSearch(await searchParams);
  const report = await adminPage((headers) => readReconciliation(headers, input, false, true)).catch((error: unknown) => {
    if (error instanceof ZodError) return null;
    throw error;
  });
  if (!report) return <p className="error" role="alert">Invalid report filters. <Link href={path}>Reset filters</Link></p>;

  const exportHref = `/api/admin/reconciliation/export?${new URLSearchParams({
    format: "csv", view: "sales", q: report.filter.q, sort: report.filter.sort, org: report.orgId,
  })}`;
  const totals = report.totals;
  return <>
    <AdminHeading title="Sales">Review cash ticket sales for the active event. Search filters the totals, table, and CSV export.</AdminHeading>
    <ReportControls path={path} filter={report.filter} options={[["serial", "Printed serial (ascending)"],
      ["serial-desc", "Printed serial (descending)"], ["recent", "Most recent activity"]]} />
    <section aria-labelledby="sales-totals">
      <h2 id="sales-totals">Sales totals</h2>
      <dl className="metrics">
        <div><dt>Tickets sold</dt><dd>{totals.cashTicketsSold}</dd></div>
        <div><dt>Gross sales</dt><dd>{formatCents(totals.grossCashCents)}</dd></div>
        <div><dt>Refunds</dt><dd>{formatCents(totals.refundsCents)}</dd></div>
        <div><dt>Net sales</dt><dd>{formatCents(totals.netCashCents)}</dd></div>
      </dl>
      <p className="policy">Amounts are shown in currency units. Sales include tickets later voided; only recorded refunds reduce net sales. Prize tickets are excluded.</p>
      <a className="button" href={exportHref}>Export sales CSV</a>
    </section>
    <section aria-labelledby="sales-table">
      <h2 id="sales-table">Sold tickets <span className="count">{report.totalRows}</span></h2>
      {report.tickets.length ? <div className="table-region" role="region" aria-label="Sold tickets" tabIndex={0}>
        <table>
          <caption className="sr-only">Sold tickets and recorded sales amounts</caption>
          <thead><tr><th scope="col">Ticket</th><th scope="col">Buyer</th><th scope="col">Booth / item</th><th scope="col">Status</th><th scope="col">Sold</th><th scope="col">Gross</th><th scope="col">Refund</th><th scope="col">Net</th></tr></thead>
          <tbody>{report.tickets.map((ticket) => <tr key={ticket.code}>
            <th scope="row">{ticket.code}</th><td>{ticket.buyer ?? "—"}</td>
            <td>{ticket.booth ?? "—"}{ticket.catalogItem && <small>{ticket.catalogItem}</small>}</td>
            <td><span className={`badge status-${ticket.status}`}>{readable(ticket.status)}</span></td>
            <td>{utcDate(ticket.issuedAt)}</td><td className="number">{formatCents(ticket.grossCashCents!)}</td>
            <td className="number">{formatCents(ticket.refundsCents!)}</td><td className="number">{formatCents(ticket.netCashCents!)}</td>
          </tr>)}</tbody>
        </table>
      </div> : <p className="empty">No sold tickets match this search.</p>}
      <Pagination path={path} filter={report.filter} totalRows={report.totalRows} />
    </section>
  </>;
}
