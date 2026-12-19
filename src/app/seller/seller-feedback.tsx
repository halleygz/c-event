import { Fragment, type ReactNode } from "react";
import type { SellerTicket, SellerTicketStatus } from "@/lib/seller-contract";
import { SellerRequestError } from "./seller-api";
import styles from "./seller.module.css";

type Tone = "success" | "warning" | "blocked" | "historical";
export type Feedback = { title: string; text?: string; tone?: Tone };

const ticketStates: Record<SellerTicketStatus, Feedback> = {
  available: { title: "Available (unsold)", tone: "success" },
  sold: { title: "Sold", tone: "historical" },
  in_use: { title: "In use", tone: "warning" },
  redeemed: { title: "Already redeemed", tone: "blocked" },
  voided: { title: "Voided", tone: "blocked" },
};

const errorTitles: Record<string, string> = {
  ACTIVE_ORGANIZATION_CHANGED: "Active event changed",
  AMBIGUOUS_SERIAL: "Ambiguous printed serial",
  AMBIGUOUS_TICKET: "Ambiguous printed serial",
  WRONG_BOOTH: "Wrong booth",
  TICKET_NOT_FOUND: "Ticket not found",
  TICKET_NOT_AVAILABLE: "Ticket not available",
  TICKET_NOT_VOIDABLE: "Ticket cannot be voided",
  TICKET_ALREADY_VOIDED: "Voided",
  BATCH_BUSY: "Batch temporarily busy",
  BATCH_EXHAUSTED: "No tickets available in this batch",
  BATCH_NOT_FOUND: "Batch not found",
  PRIZE_LINKED_TICKET: "Linked to prize history",
  DEPENDENT_FULFILLMENT_BLOCKED: "Fulfillment could not be safely changed",
  RETRY_LATER: "Server temporarily unavailable",
  UNAUTHENTICATED: "Sign-in required",
  NO_ACTIVE_ORGANIZATION: "No active event",
  FORBIDDEN: "Access denied",
};

export function errorFeedback(error: unknown): Feedback {
  if (!(error instanceof SellerRequestError)) {
    return { title: "Server not reached", text: "Check your connection and try again.", tone: "warning" };
  }
  if (error.code === "WRONG_BOOTH") {
    const booth = error.details?.boothName;
    return {
      title: "Wrong booth", tone: "warning",
      text: typeof booth === "string" ? `This belongs to ${booth}.` : "This belongs to another booth in this event.",
    };
  }
  const status = error.details?.status;
  const ticket = typeof status === "string" && Object.hasOwn(ticketStates, status) ? ticketStates[status as SellerTicketStatus] : undefined;
  const actor = error.details?.actorName;
  const at = error.details?.at;
  const recorded = [typeof actor === "string" ? actor : "", typeof at === "string" ? formatTime(at) : ""].filter(Boolean).join(" · ");
  return {
    title: error.code === "PRIZE_LINKED_TICKET" ? errorTitles[error.code] : ticket?.title ?? errorTitles[error.code] ?? "Request not completed",
    text: recorded ? `${error.message} Previous record: ${recorded}.` : error.message,
    tone: ticket?.tone ?? "warning",
  };
}

export function Notice({ feedback, alert = false }: { feedback: Feedback; alert?: boolean }) {
  return (
    <div className={`${styles.notice} ${feedback.tone ? styles[feedback.tone] : ""}`} role={alert ? "alert" : "status"}>
      <strong>{feedback.title}</strong>
      {feedback.text && <p>{feedback.text}</p>}
    </div>
  );
}

export function formatAmount(cents: number) {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

export function amountCents(amount: string): number | null {
  const match = /^([0-9]{1,8})(?:[.,]([0-9]{1,2}))?$/.exec(amount.trim());
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return cents <= 2_147_483_647 ? cents : null;
}

function formatTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium", timeStyle: "medium",
  }).format(date);
}

export function Time({ value }: { value: string }) {
  return <time dateTime={value}>{formatTime(value)}</time>;
}

export function Details({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className={styles.details}>
      {rows.map(([label, value]) => <Fragment key={label}><dt>{label}</dt><dd>{value}</dd></Fragment>)}
    </dl>
  );
}

export function TicketCard({ ticket, compact = false, children }: { ticket: SellerTicket; compact?: boolean; children?: ReactNode }) {
  const state = ticketStates[ticket.status];
  const rows: [string, ReactNode][] = [];
  if (!compact) {
    if (ticket.buyerName) rows.push(["Buyer", ticket.buyerName]);
    if (ticket.boothName) rows.push(["Booth", ticket.boothName]);
    if (ticket.catalogItemName) rows.push(["Item", ticket.catalogItemName]);
    if (ticket.isPrizeTicket) rows.push(["Issued as", "Prize ticket"]);
    if (ticket.cashAmountCents !== null) rows.push(["Recorded sale", formatAmount(ticket.cashAmountCents)]);
  } else if (ticket.boothName) {
    rows.push(["Booth", ticket.boothName]);
  }
  if (!compact && ticket.soldAt) rows.push(["Sold at", <Time key="soldAt" value={ticket.soldAt} />]);
  if (ticket.redeemedAt) rows.push(["Redeemed at", <Time key="redeemedAt" value={ticket.redeemedAt} />]);
  if (ticket.voidedAt) rows.push(["Voided at", <Time key="voidedAt" value={ticket.voidedAt} />]);
  if (!compact && ticket.voidReason) rows.push(["Void reason", ticket.voidReason]);
  if (!compact && ticket.refundAmountCents > 0) rows.push(["Recorded refund", formatAmount(ticket.refundAmountCents)]);

  return (
    <article className={`${styles.ticket} ${state.tone ? styles[state.tone] : ""}`} aria-label={`Ticket ${ticket.code}`}>
      <div className={styles.ticketHeading}>
        <span className={styles.ticketCode}>{ticket.code}</span>
        <strong>{state.title}</strong>
      </div>
      {rows.length > 0 && <Details rows={rows} />}
      {compact && ticket.status === "available" && <p>Not reserved. The sale will recheck this ticket.</p>}
      {children}
    </article>
  );
}
