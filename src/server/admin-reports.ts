import "server-only";
import { z } from "zod";
import { permissions, withAuthorizedTransaction } from "./authorization";
import { OperationError } from "./operation-error";

export const reportPolicy =
  "Gross cash is the stored sale amount, including sales later voided. Only recorded cash refunds reduce gross cash; " +
  "voids do not imply refunds. Prize tickets are excluded from gross, refunds and net. " +
  "Voids include unsold inventory; redeemed counts include tickets later voided.";
export const reportPageSize = 50;
export const exportLimit = 10_000;
const searchTerm = z.string().trim().max(160).default("");
const pageNumber = z.string().regex(/^[1-9]\d{0,6}$/).transform(Number).optional().default(1);
const reconciliationFilter = z.object({
  q: searchTerm, page: pageNumber,
  sort: z.enum(["serial", "serial-desc", "recent"]).default("serial"),
});
const auditFilter = z.object({ q: searchTerm, page: pageNumber, sort: z.enum(["newest", "oldest"]).default("newest") });

export function reportParams(params: URLSearchParams) {
  return { q: params.get("q") ?? undefined, page: params.get("page") ?? undefined, sort: params.get("sort") ?? undefined };
}

/** Match an exact numeric serial across prefixes, a literal partial printed code, or literal buyer text. */
const matchingTicket = `
  t.org_id = $1 AND ($2::text = '' OR CASE WHEN $2 ~ '^[0-9]+$'
    THEN t.serial_number::text = ltrim($2, '0')
    ELSE strpos(lower(t.display_code), lower($2)) > 0
      OR strpos(lower(t.buyer_name), lower($2)) > 0 END)`;

export type TicketReportRow = {
  code: string; serial: number; buyer: string | null; booth: string | null; catalogItem: string | null; status: string;
  provenance: "cash" | "prize" | "unsold"; parentCode: string | null;
  grossCashCents: number | null; refundsCents: number | null; netCashCents: number | null;
  score: number | null; prize: string | null; prizeStatus: string | null;
  issuedAt: string | null; redeemedAt: string | null; voidedAt: string | null; voidReason: string | null;
};

export type ReportTotals = {
  cashTicketsSold: string; prizeTicketsIssued: string; voided: string; redeemed: string;
  grossCashCents: string; refundsCents: string; netCashCents: string;
};

const ticketOrder = {
  serial: "prefix, serial, id",
  "serial-desc": "prefix DESC, serial DESC, id DESC",
  recent: "last_operation DESC NULLS LAST, prefix, serial, id",
};

export function readReconciliation(headers: Headers, input: unknown, exportAll = false, salesOnly = false) {
  return withAuthorizedTransaction(headers, permissions.administer, async (tx, actor) => {
    const filter = reconciliationFilter.parse(input);
    const limit = exportAll ? exportLimit : reportPageSize;
    const offset = exportAll ? 0 : (filter.page - 1) * reportPageSize;
    const order = ticketOrder[filter.sort];
    // One statement gives totals and details the same MVCC snapshot, including during live transactions.
    const { rows: [report] } = await tx.query<{
      totalRows: string; totals: ReportTotals; tickets: TicketReportRow[];
    }>(`
      WITH matched AS (
        SELECT t.*, NOT t.is_prize_ticket AND t.sold_at IS NOT NULL AS cash
        FROM carnival.tickets t WHERE ${matchingTicket} ${salesOnly ? "AND NOT t.is_prize_ticket AND t.sold_at IS NOT NULL" : ""}
      ), page AS (
        SELECT t.id, t.prefix COLLATE "C" AS prefix, t.serial_number AS serial, t.display_code AS code, t.buyer_name AS buyer,
          b.name AS booth, coalesce((SELECT string_agg(l.quantity::text || ' x ' || l.item_name, ', ' ORDER BY l.item_name)
            FROM carnival.kitchen_orders ko JOIN carnival.kitchen_order_lines l ON l.order_id = ko.id
            WHERE ko.org_id = t.org_id AND ko.ticket_id = t.id AND ko.prize_claim_id IS NULL), i.name) AS "catalogItem", t.status, p.display_code AS "parentCode",
          (SELECT (e.metadata->>'points')::integer FROM carnival.ticket_events e WHERE e.org_id = t.org_id AND e.ticket_id = t.id AND e.event_type = 'note' AND e.metadata->>'kind' = 'game_score' ORDER BY e.id DESC LIMIT 1) AS score,
          coalesce((SELECT e.metadata->>'rewardName' FROM carnival.ticket_events e WHERE e.org_id = t.org_id AND e.ticket_id = t.id AND ((e.event_type = 'note' AND e.metadata->>'kind' = 'game_score') OR e.event_type = 'prize_issued') AND e.metadata->>'rewardName' IS NOT NULL ORDER BY e.id DESC LIMIT 1), (SELECT coalesce(ri.name, rb.name) FROM carnival.prize_claims pc LEFT JOIN carnival.catalog_items ri ON ri.org_id = pc.org_id AND ri.id = pc.reward_catalog_item_id LEFT JOIN carnival.booths rb ON rb.org_id = pc.org_id AND rb.id = pc.reward_bonus_booth_id WHERE pc.org_id = t.org_id AND pc.winning_ticket_id = t.id ORDER BY pc.issued_at DESC LIMIT 1)) AS prize,
          (SELECT pc.status FROM carnival.prize_claims pc WHERE pc.org_id = t.org_id AND pc.winning_ticket_id = t.id ORDER BY pc.issued_at DESC LIMIT 1) AS "prizeStatus",
          CASE WHEN t.cash THEN 'cash' WHEN t.is_prize_ticket THEN 'prize' ELSE 'unsold' END AS provenance,
          CASE WHEN t.cash THEN t.cash_amount_cents END AS "grossCashCents",
          CASE WHEN t.cash THEN t.refund_amount_cents END AS "refundsCents",
          CASE WHEN t.cash THEN t.cash_amount_cents - t.refund_amount_cents END AS "netCashCents",
          t.sold_at AS "issuedAt", t.redeemed_at AS "redeemedAt", t.voided_at AS "voidedAt", t.void_reason AS "voidReason",
          greatest(t.sold_at, t.redeemed_at, t.voided_at) AS last_operation
        FROM matched t LEFT JOIN carnival.booths b ON b.org_id = t.org_id AND b.id = t.booth_id
        LEFT JOIN carnival.catalog_items i ON i.org_id = t.org_id AND i.id = t.catalog_item_id
        LEFT JOIN carnival.tickets p ON p.org_id = t.org_id AND p.id = t.parent_ticket_id
        ORDER BY ${order} LIMIT $3 OFFSET $4
      )
      SELECT count(*)::text AS "totalRows",
        jsonb_build_object(
          'cashTicketsSold', (count(*) FILTER (WHERE cash))::text,
          'prizeTicketsIssued', (count(*) FILTER (WHERE is_prize_ticket))::text,
          'voided', (count(voided_at))::text, 'redeemed', (count(redeemed_at))::text,
          'grossCashCents', coalesce(sum(cash_amount_cents) FILTER (WHERE cash), 0)::text,
          'refundsCents', coalesce(sum(refund_amount_cents) FILTER (WHERE cash), 0)::text,
          'netCashCents', coalesce(sum(cash_amount_cents - refund_amount_cents) FILTER (WHERE cash), 0)::text
        ) AS totals,
        (SELECT coalesce(jsonb_agg(to_jsonb(page) - 'id' - 'prefix' - 'last_operation' ORDER BY ${order}), '[]') FROM page) AS tickets
      FROM matched`, [actor.orgId, filter.q, limit, offset]);
    if (exportAll && Number(report.totalRows) > exportLimit) {
      throw new OperationError(400, "EXPORT_TOO_LARGE", "Narrow the search before exporting more than 10,000 ticket rows.");
    }
    return { ...report, orgId: actor.orgId, filter, policy: reportPolicy };
  });
}

export type AuditRow = {
  eventId: string; createdAt: string; code: string; buyer: string | null;
  eventType: string; actorName: string; booth: string | null; metadata: Record<string, unknown>;
};

export function readAudit(headers: Headers, input: unknown) {
  return withAuthorizedTransaction(headers, permissions.administer, async (tx, actor) => {
    const filter = auditFilter.parse(input);
    const direction = filter.sort === "newest" ? "DESC" : "ASC";
    const { rows: [result] } = await tx.query<{ totalRows: string; events: AuditRow[] }>(`
      WITH matched AS (
        SELECT e.id, e.created_at, t.display_code, t.buyer_name, e.event_type, e.booth_id, e.actor_user_id, e.metadata
        FROM carnival.tickets t JOIN carnival.ticket_events e ON e.org_id = t.org_id AND e.ticket_id = t.id
        WHERE ${matchingTicket}
      ), page AS (
        SELECT e.id, e.id::text AS "eventId", e.created_at AS "createdAt", e.display_code AS code, e.buyer_name AS buyer,
          e.event_type AS "eventType", u.name AS "actorName", b.name AS booth, e.metadata
        FROM matched e JOIN neon_auth."user" u ON u.id = e.actor_user_id
        LEFT JOIN carnival.booths b ON b.org_id = $1 AND b.id = e.booth_id
        ORDER BY e.created_at ${direction}, e.id ${direction} LIMIT $3 OFFSET $4
      )
      SELECT (SELECT count(*)::text FROM matched) AS "totalRows",
        coalesce(jsonb_agg(to_jsonb(page) - 'id' ORDER BY "createdAt" ${direction}, id ${direction}), '[]') AS events
      FROM page`, [actor.orgId, filter.q, reportPageSize, (filter.page - 1) * reportPageSize]);
    return { ...result, orgId: actor.orgId, filter };
  });
}

export function formatCents(value: number | string) {
  const cents = BigInt(value);
  return `${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`;
}
