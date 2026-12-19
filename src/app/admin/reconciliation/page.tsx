import Link from "next/link";
import { ZodError } from "zod";
import { AdminHeading, readable } from "@/components/admin-cards";
import { Pagination, readSearch, ReportControls, utcDate, type Search } from "@/components/report-controls";
import { formatCents, readReconciliation, type ReportTotals } from "@/server/admin-reports";
import { adminPage } from "@/server/page-access";

const path = "/admin/reconciliation";

function Summary({ totals }: { totals: ReportTotals }) {
  const metrics = [
    ["Cash tickets sold", totals.cashTicketsSold], ["Prize tickets issued", totals.prizeTicketsIssued],
    ["Voided tickets", totals.voided], ["Redeemed tickets", totals.redeemed],
    ["Gross cash", formatCents(totals.grossCashCents)], ["Cash refunds", formatCents(totals.refundsCents)],
    ["Net cash", formatCents(totals.netCashCents)],
  ];
  return <dl className="metrics" aria-label="Reconciliation totals">{metrics.map(([label, value]) =>
    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

function amount(value: number | null) {
  return value === null ? "—" : formatCents(value);
}

export default async function ReconciliationPage({ searchParams }: { searchParams: Promise<Search> }) {
  const input = readSearch(await searchParams);
  const report = await adminPage((headers) => readReconciliation(headers, input)).catch((error: unknown) => {
    if (error instanceof ZodError) return null;
    throw error;
  });
  const exportHref = (format: string) =>
    `/api/admin/reconciliation/export?${new URLSearchParams({
      format, q: report?.filter.q ?? "", sort: report?.filter.sort ?? "", org: report?.orgId ?? "",
    })}`;
  return <>
    <AdminHeading title="Reconciliation">Review ticket activity and cash totals for the active event. Filters apply to totals and exports. Booth and item labels use their current names.</AdminHeading>
    {!report ? <p className="error" role="alert">Invalid report filters. <Link href={path}>Reset filters</Link></p> : <>
      <ReportControls path={path} filter={report.filter} options={[["serial", "Printed serial (ascending)"],
        ["serial-desc", "Printed serial (descending)"], ["recent", "Most recent activity"]]} />
      <section aria-labelledby="reconciliation-totals">
        <h2 id="reconciliation-totals">Totals for matching tickets</h2>
        <Summary totals={report.totals} />
        <p className="policy">{report.policy} Monetary amounts are shown in currency units.</p>
        <div className="actions">
          <a className="button" href={exportHref("csv")}>Export CSV</a>
          <a className="button secondary" href={exportHref("pdf")}>Export PDF</a>
        </div>
      </section>
      <section aria-labelledby="matching-tickets">
        <h2 id="matching-tickets">Matching tickets <span className="count">{report.totalRows}</span></h2>
        {report.tickets.length ? <div className="table-region" role="region" aria-label="Matching tickets" tabIndex={0}>
          <table>
            <caption className="sr-only">Matching tickets and recorded cash amounts</caption>
            <thead><tr><th scope="col">Ticket</th><th scope="col">Buyer / booth / item</th><th scope="col">Status / provenance</th>
              <th scope="col">Score / prize</th><th scope="col">Gross</th><th scope="col">Refund</th><th scope="col">Net</th><th scope="col">Lifecycle</th></tr></thead>
            <tbody>{report.tickets.map((ticket) => <tr key={ticket.code}>
              <th scope="row">{ticket.code}</th><td>{ticket.buyer ?? "—"}<small>{ticket.booth ?? "—"}</small>
                {ticket.catalogItem && <small>{ticket.catalogItem}</small>}</td>
              <td><span className={`badge status-${ticket.status}`}>{readable(ticket.status)}</span><small>
                {readable(ticket.provenance)}{ticket.parentCode && ` · Parent ${ticket.parentCode}`}</small></td>
              <td>{ticket.score !== null ? ticket.score : "—"}{ticket.prize && <small>{ticket.prize} · {readable(ticket.prizeStatus ?? "")}</small>}</td>
              <td className="number">{amount(ticket.grossCashCents)}</td><td className="number">{amount(ticket.refundsCents)}</td>
              <td className="number">{amount(ticket.netCashCents)}</td>
              <td>{ticket.issuedAt || ticket.voidedAt ? <details><summary>Ticket details</summary>
                <dl className="ticket-details">
                  <dt>Issued</dt><dd>{utcDate(ticket.issuedAt)}</dd>
                  <dt>Redeemed</dt><dd>{utcDate(ticket.redeemedAt)}</dd>
                  <dt>Voided</dt><dd>{utcDate(ticket.voidedAt)}</dd>
                  {ticket.voidReason && <><dt>Void reason</dt><dd>{ticket.voidReason}</dd></>}
                </dl></details> : "—"}</td>
            </tr>)}</tbody>
          </table>
        </div> : <p className="empty">No tickets on this page.</p>}
        <Pagination path={path} filter={report.filter} totalRows={report.totalRows} />
      </section>
    </>}
  </>;
}
