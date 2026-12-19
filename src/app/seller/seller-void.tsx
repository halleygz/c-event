import { useEffect, useRef, useState, type FormEvent } from "react";
import type { SellerMutationResponse, SellerSearchBy, SellerTicket, SellerVoidReceipt } from "@/lib/seller-contract";
import { amountCents, Details, formatAmount, Notice, Time, type Feedback } from "./seller-feedback";
import { LookupResults, SearchField, Segments, useTicketLookup } from "./seller-search";
import { isOutstanding, WriteFeedback, type WriteControls } from "./seller-write";
import styles from "./seller.module.css";

const choices = [["code", "Printed code"], ["buyer", "Buyer name"]] as const;

function VoidDialog({ ticket, cancel, writes, isAdmin }: {
  ticket: SellerTicket;
  cancel: () => void;
  writes: WriteControls;
  isAdmin: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const reasonField = useRef<HTMLTextAreaElement>(null);
  const [reason, setReason] = useState("");
  const [refund, setRefund] = useState("");
  const [invalid, setInvalid] = useState<Feedback | null>(null);
  const recorded = ticket.cashAmountCents ?? 0;
  const canRefund = ticket.status !== "available" && ticket.status !== "voided" && !ticket.isPrizeTicket && recorded > 0;
  const blocked = isOutstanding(writes.state);

  useEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    reasonField.current?.focus();
    return () => modal?.close();
  }, []);

  function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked || !reason.trim()) return;
    const refundAmountCents = canRefund && refund.trim() ? amountCents(refund) : undefined;
    if (refundAmountCents === null || (refundAmountCents ?? 0) > recorded) {
      setInvalid({ title: "Enter a valid refund", text: `A refund cannot exceed the recorded sale of ${formatAmount(recorded)}.`, tone: "warning" });
      return;
    }
    setInvalid(null);
    writes.submit({
      kind: "void", body: {
        code: ticket.code, reason: reason.trim(),
        ...(refundAmountCents === undefined ? {} : { refundAmountCents }),
      },
    });
  }

  function edit() {
    writes.clear();
    setInvalid(null);
  }

  function dismiss() {
    if (writes.state.phase === "pending") return;
    if (writes.state.phase === "unconfirmed") writes.detach();
    dialog.current?.close();
    cancel();
  }

  return (
    <dialog ref={dialog} className={styles.dialog} aria-labelledby="seller-void-title"
      aria-describedby="seller-void-warning" onCancel={(event) => { event.preventDefault(); dismiss(); }}>
      <h2 id="seller-void-title">Void ticket {ticket.code}?</h2>
      <p id="seller-void-warning">Voiding permanently blocks this ticket. The reason is recorded in the event audit. This cannot be undone.</p>
      {isAdmin && <p><strong>Admin override:</strong> Outstanding claims and orders will be cancelled; unused issued bonus tickets may also be voided. Completed fulfillment stays in history.</p>}
      <form onSubmit={confirm} className={styles.stack}>
        <fieldset className={styles.stack} disabled={blocked}>
          <div className={styles.field}>
            <label htmlFor="seller-void-reason">Reason (required)</label>
            <textarea ref={reasonField} id="seller-void-reason" value={reason} required maxLength={500} rows={2}
              onChange={(event) => { setReason(event.currentTarget.value); edit(); }} />
          </div>
          {canRefund && (
            <div className={styles.field}>
              <label htmlFor="seller-void-refund">Cash refund (optional)</label>
              <input id="seller-void-refund" inputMode="decimal" maxLength={11} placeholder="0.00" value={refund}
                aria-describedby="seller-void-refund-hint" onChange={(event) => { setRefund(event.currentTarget.value); edit(); }} />
              <small id="seller-void-refund-hint">Leave blank for no refund. Recorded sale: {formatAmount(recorded)}.</small>
            </div>
          )}
        </fieldset>
        {invalid && <Notice feedback={invalid} alert />}
        <WriteFeedback state={writes.state} retry={writes.retry} detach={dismiss} kind="void" />
        {!blocked && (
          <div className={styles.buttonRow}>
            <button type="button" className={styles.secondary} onClick={dismiss}>Cancel</button>
            <button type="submit" className={styles.danger} disabled={!reason.trim()}>Confirm void</button>
          </div>
        )}
      </form>
    </dialog>
  );
}

export function LookupPanel({ orgId, isAdmin, receipt, clearReceipt, writes }: {
  orgId: string;
  isAdmin: boolean;
  receipt: (SellerMutationResponse<SellerVoidReceipt> & { fresh: boolean }) | null;
  clearReceipt: () => void;
  writes: WriteControls;
}) {
  const [by, setBy] = useState<SellerSearchBy>("code");
  const [query, setQuery] = useState("");
  const [voidTarget, setVoidTarget] = useState<SellerTicket | null>(null);
  const lookup = useTicketLookup(orgId);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const receiptElement = useRef<HTMLDivElement>(null);
  const blocked = isOutstanding(writes.state);

  useEffect(() => {
    if (receipt) receiptElement.current?.focus();
  }, [receipt]);

  function clear() {
    setVoidTarget(null);
    clearReceipt();
    writes.clear();
    lookup.clear();
  }

  return (
    <section className={`${styles.panel} ${styles.stack}`} aria-labelledby="seller-lookup-heading">
      <div>
        <p className={styles.step}>Disputes &amp; mistakes</p>
        <h2 id="seller-lookup-heading">Find a ticket</h2>
        <p className={styles.subtle}>Check a printed code or search by buyer name.</p>
      </div>
      <Segments label="Search by" choices={choices} value={by} onChange={(value) => {
        if (value !== by) { setBy(value); setQuery(""); clear(); }
      }} disabled={blocked} />
      <SearchField id="seller-lookup-query" by={by} value={query}
        onChange={(value) => { setQuery(value); clear(); }}
        onSubmit={() => {
          setVoidTarget(null); clearReceipt(); writes.clear(); void lookup.lookup(query, by);
        }}
        busy={lookup.state.kind === "loading"} disabled={blocked} button="Find tickets" />
      {receipt ? (
        <div className={`${styles.receipt} ${receipt.fresh ? styles.success : styles.warning}`} ref={receiptElement} tabIndex={-1} role="status">
          <h3>{receipt.fresh ? "Void confirmed" : receipt.replayed ? "Void already recorded" : "Delayed void recorded"}</h3>
          <p className={styles.printedCode}>{receipt.data.code}</p>
          <p>{receipt.fresh ? "Do not accept this ticket." : "Check the current ticket status. Do not issue a refund based on this receipt."}</p>
          <Details rows={[
            ["Reason", receipt.data.reason],
            ["Recorded refund", formatAmount(receipt.data.refundAmountCents)],
            ["Recorded by", receipt.data.voidedByName],
            ["Recorded at", <Time key="voidedAt" value={receipt.data.voidedAt} />],
          ]} />
          {receipt.data.voidedBonusCodes && receipt.data.voidedBonusCodes.length > 0 && <p>Also voided bonus tickets: {receipt.data.voidedBonusCodes.join(", ")}.</p>}
          {receipt.data.cancelledClaimIds && receipt.data.cancelledClaimIds.length > 0 && <p>Cancelled pending claims: {receipt.data.cancelledClaimIds.length}.</p>}
          {receipt.data.cancelledKitchenOrderIds && receipt.data.cancelledKitchenOrderIds.length > 0 && <p>Cancelled open kitchen orders: {receipt.data.cancelledKitchenOrderIds.length}.</p>}
        </div>
      ) : (
        <LookupResults state={lookup.state} by={by} action={(ticket) => (
          !isAdmin && ticket.isPrizeTicket ? <p>Ask an administrator about voiding prize tickets.</p> : ticket.status !== "voided" && (isAdmin || ticket.status === "available" || ticket.status === "sold") && (
            <button type="button" className={styles.danger} disabled={blocked}
              aria-label={`Void ticket ${ticket.code}`}
              onClick={(event) => { trigger.current = event.currentTarget; writes.clear(); setVoidTarget(ticket); }}>
              Void ticket
            </button>
          )
        )} />
      )}
      {voidTarget && !receipt && <VoidDialog ticket={voidTarget} isAdmin={isAdmin} writes={writes} cancel={() => {
        setVoidTarget(null);
        writes.clear();
        trigger.current?.focus();
      }} />}
    </section>
  );
}
