import { useEffect, useRef, useState, type FormEvent } from "react";
import type { SellerBatch, SellerMutationResponse, SellerOptions, SellerSaleInput, SellerSaleReceipt } from "@/lib/seller-contract";
import { getSellerData } from "./seller-api";
import { Details, errorFeedback, formatAmount, Notice, Time, type Feedback } from "./seller-feedback";
import { LookupResults, SearchField, Segments, useTicketLookup } from "./seller-search";
import { isOutstanding, WriteFeedback, type WriteControls } from "./seller-write";
import styles from "./seller.module.css";

const modes = [["next", "Next available"], ["exact", "Exact ticket"]] as const;

function printedRange(batch: SellerBatch) {
  const prefix = batch.prefix ? `${batch.prefix}-` : "";
  const code = (serial: number) => `${prefix}${String(serial).padStart(4, "0")}`;
  return `${code(batch.startSerial)} – ${code(batch.endSerial)}${batch.description ? ` · ${batch.description}` : ""}`;
}

export function SalePanel({ orgId, receipt, clearReceipt, writes }: {
  orgId: string;
  receipt: (SellerMutationResponse<SellerSaleReceipt> & { fresh: boolean }) | null;
  clearReceipt: () => void;
  writes: WriteControls;
}) {
  const [options, setOptions] = useState<SellerOptions | null>(null);
  const [optionsError, setOptionsError] = useState<Feedback | null>(null);
  const [optionsVersion, setOptionsVersion] = useState(0);
  const [mode, setMode] = useState<SellerSaleInput["mode"]>("next");
  const [exact, setExact] = useState("");
  const [buyerName, setBuyerName] = useState("");
  const [chosenBatch, setBatch] = useState("");
  const [chosenBooth, setBooth] = useState("");
  const [chosenItem, setItem] = useState("");
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [invalid, setInvalid] = useState<Feedback | null>(null);
  const lookup = useTicketLookup(orgId);
  const receiptElement = useRef<HTMLDivElement>(null);
  const buyerField = useRef<HTMLInputElement>(null);
  const focusBuyer = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    getSellerData<SellerOptions>("options", orgId, controller.signal).then((result) => {
      if (!controller.signal.aborted) setOptions(result);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setOptionsError(errorFeedback(error));
    });
    return () => controller.abort();
  }, [orgId, optionsVersion]);

  useEffect(() => {
    if (receipt) receiptElement.current?.focus();
    else if (focusBuyer.current) {
      focusBuyer.current = false;
      buyerField.current?.focus();
    }
  }, [receipt]);

  const blocked = isOutstanding(writes.state);
  const batch = options?.batches.find(({ id }) => id === chosenBatch);
  const booth = options?.booths.find(({ id }) => id === chosenBooth)
    ?? (!chosenBooth && options?.booths.length === 1 ? options.booths[0] : undefined);
  const food = booth?.type === "food";
  const items = booth ? options!.catalogItems.filter((item) => item.boothId === booth.id
    && (food ? item.category === "food" || item.category === "drink" : item.category === "game_entry")) : [];
  const item = items.find(({ id }) => id === chosenItem);
  const selectedItems = items.filter((choice) => (quantities[choice.id] ?? 0) > 0);
  const foodCount = selectedItems.filter((choice) => choice.category === "food").reduce((sum, choice) => sum + quantities[choice.id], 0);
  const total = selectedItems.reduce((sum, choice) => sum + choice.priceCents * quantities[choice.id], 0);
  const recheck = writes.state.phase === "rejected" && writes.state.recheckTicket;
  const ticket = !recheck && lookup.state.kind === "found" && !lookup.state.result.hasMore && lookup.state.result.tickets.length === 1
    ? lookup.state.result.tickets[0] : null;

  function edit() {
    if (recheck) lookup.clear();
    writes.clear();
    setInvalid(null);
  }

  function refreshOptions() {
    edit();
    setOptions(null);
    setOptionsError(null);
    setOptionsVersion((n) => n + 1);
  }

  function sell(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked || !options || !booth) return;
    const selection = mode === "next"
      ? (batch ? { mode, batchId: batch.id } : null)
      : (ticket?.status === "available" ? { mode, code: ticket.code } : null);
    if (!selection) {
      setInvalid({ title: mode === "next" ? "Select a printed batch" : "Check an available printed ticket first", tone: "warning" });
      return;
    }
    if (!buyerName.trim()) {
      setInvalid({ title: "Enter the buyer’s name", tone: "warning" });
      buyerField.current?.focus();
      return;
    }
    if (food && foodCount < 2) {
      setInvalid({ title: "Select at least two food items", tone: "warning" });
      return;
    }
    setInvalid(null);
    writes.submit({ kind: "sale", body: {
      ...selection, buyerName: buyerName.trim(), boothId: booth.id,
      ...(food ? { items: selectedItems.map((choice) => ({ catalogItemId: choice.id, quantity: quantities[choice.id] })) } : item ? { catalogItemId: item.id } : {}),
    } });
  }

  function nextSale() {
    setExact("");
    setBuyerName("");
    setQuantities({});
    lookup.clear();
    edit();
    focusBuyer.current = true;
    clearReceipt();
  }

  if (receipt) {
    const { data, fresh, replayed } = receipt;
    const rows: Parameters<typeof Details>[0]["rows"] = [
      ["Booth", data.boothName], ["Buyer", data.buyerName], ["Recorded cash", formatAmount(data.cashAmountCents)],
      ["Recorded by", data.soldByName], ["Recorded at", <Time key="soldAt" value={data.soldAt} />],
    ];
    if (data.items?.length) rows.splice(1, 0, ["Items", data.items.map((entry) => `${entry.quantity} × ${entry.name} (${formatAmount(entry.unitPriceCents)} each)`).join(", ")]);
    else if (data.catalogItemName) rows.splice(1, 0, ["Item", data.catalogItemName]);
    return (
      <section className={`${styles.receipt} ${fresh ? styles.success : styles.warning}`} aria-labelledby="seller-sale-receipt" tabIndex={-1} ref={receiptElement}>
        <div role="status">
          <h2 id="seller-sale-receipt">{fresh ? "Sale confirmed" : replayed ? "Sale already recorded" : "Delayed sale recorded"}</h2>
          <p className={styles.printedCode}>{data.code}</p>
          <p><strong>{fresh ? `Hand out only the printed ticket marked ${data.code}.` : replayed ? "Do not hand out another ticket." : "Do not hand out a ticket based on this delayed receipt."}</strong></p>
          {!fresh && <p>This receipt is not the current ticket status. Verify the ticket and reconcile with a supervisor before taking any action.</p>}
          {fresh && data.kitchenOrderId && <p>Kitchen order recorded.</p>}
          <Details rows={rows} />
        </div>
        <div className={styles.buttonRow}>
          <button type="button" className={styles.secondary} onClick={nextSale}>Start another sale</button>
        </div>
      </section>
    );
  }

  return (
    <section className={`${styles.panel} ${styles.stack}`} aria-labelledby="seller-new-sale">
      <div className={styles.panelHeading}>
        <div>
          <p className={styles.step}>01 · Printed stock</p>
          <h2 id="seller-new-sale">New sale</h2>
        </div>
        {options && <button type="button" className={styles.secondary} disabled={blocked} onClick={refreshOptions}>Refresh options</button>}
      </div>
      <Segments label="Ticket selection" choices={modes} value={mode} onChange={(value) => { setMode(value); edit(); }} disabled={blocked} />
      {mode === "next" ? (
        <div className={styles.field}>
          <label htmlFor="seller-batch">Printed batch</label>
          <select id="seller-batch" form="seller-sale-details" value={batch?.id ?? ""} required disabled={blocked || !options}
            aria-describedby="seller-batch-hint" onChange={(event) => { setBatch(event.currentTarget.value); edit(); }}>
            <option value="" disabled>{options?.batches.length ? "Select a printed batch" : "No printed batches"}</option>
            {options?.batches.map((choice) => <option key={choice.id} value={choice.id}>{printedRange(choice)}</option>)}
          </select>
          <small id="seller-batch-hint">The server assigns the next available ticket from this batch only.</small>
        </div>
      ) : (
        <>
          <SearchField id="seller-exact" by="code" value={exact}
            onChange={(value) => { setExact(value); lookup.clear(); edit(); }}
            onSubmit={() => { edit(); void lookup.lookup(exact, "code"); }}
            busy={lookup.state.kind === "loading"} disabled={blocked} button="Check ticket" />
          {!recheck && <LookupResults state={lookup.state} by="code" compact />}
        </>
      )}
      {!options && (optionsError ? (
        <>
          <Notice feedback={optionsError} alert />
          <button type="button" className={styles.secondary} onClick={refreshOptions}>Retry loading sale options</button>
        </>
      ) : <Notice feedback={{ title: "Loading sale options…" }} />)}
      {options && !options.booths.length && <Notice feedback={{ title: "No active booths in your scope", text: "An admin can confirm which booth you can sell for.", tone: "warning" }} />}
      <form id="seller-sale-details" aria-label="Sale details" onSubmit={sell} className={styles.stack}>
        <fieldset disabled={blocked || !options}>
          <legend className={styles.selector}><span className={styles.step}>02 · </span>Buyer &amp; destination</legend>
          <div className={styles.fields}>
            <div className={styles.field}>
              <label htmlFor="seller-sale-buyer">Buyer name</label>
              <input ref={buyerField} id="seller-sale-buyer" autoComplete="off" autoCapitalize="words"
                maxLength={160} value={buyerName} required onChange={(event) => { setBuyerName(event.currentTarget.value); edit(); }} />
            </div>
            <div className={styles.field}>
              <label htmlFor="seller-booth">Destination booth</label>
              <select id="seller-booth" value={booth?.id ?? ""} required onChange={(event) => {
                setBooth(event.currentTarget.value); setItem(""); setQuantities({}); edit();
              }}>
                <option value="" disabled>Select a booth</option>
                {options?.booths.map((choice) => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
              </select>
            </div>
            {booth && !food && items.length > 0 && (
              <div className={styles.field}>
                <label htmlFor="seller-item">{food ? "Food or drink item" : "Catalog item (optional)"}</label>
                <select id="seller-item" required={food} value={item?.id ?? ""} onChange={(event) => { setItem(event.currentTarget.value); edit(); }}>
                  <option value="">{food ? "Select a priced item" : "No catalog item"}</option>
                  {items.map((choice) => <option key={choice.id} value={choice.id}>{choice.name}{food ? ` - ${formatAmount(choice.priceCents)}` : ""}</option>)}
                </select>
              </div>
            )}
            {booth && !food && <p className={`${styles.price} ${styles.fullField}`}>Booth price: {booth.priceCents == null ? "Not configured - ask an administrator" : formatAmount(booth.priceCents)}. The server records the current price.</p>}
            {food && <div className={`${styles.field} ${styles.fullField}`}>
              <strong>Food and drinks</strong>
              <small>Select at least two food items. Drinks do not count toward the minimum.</small>
              {items.map((choice) => <div key={choice.id} className={styles.field}>
                <label htmlFor={`quantity-${choice.id}`}>{choice.name} ({choice.category}) · {formatAmount(choice.priceCents)} each</label>
                <input id={`quantity-${choice.id}`} type="number" min="0" max="99" step="1" inputMode="numeric" value={quantities[choice.id] ?? 0}
                  onChange={(event) => { const value = event.currentTarget.value; setQuantities((old) => ({ ...old, [choice.id]: value === "" ? 0 : Math.max(0, Math.min(99, Math.floor(Number(value) || 0))) })); edit(); }} />
              </div>)}
              <p aria-live="polite">Food items: {foodCount} (minimum 2)</p>
              <p className={styles.price}>Total: {formatAmount(total)}</p>
              <small>The server confirms current prices when the sale is submitted.</small>
            </div>}
          </div>
        </fieldset>
        {food && items.length === 0 && <Notice feedback={{ title: "No priced food or drink items at this booth", text: "An admin must add an active item before you can sell here.", tone: "warning" }} />}
        {invalid && <Notice feedback={invalid} alert />}
        <WriteFeedback state={writes.state} retry={writes.retry} detach={writes.detach} kind="sale" />
        {writes.state.phase !== "unconfirmed" && (
          <button className={styles.primary} type="submit" disabled={blocked || !options || !booth || (!food && booth.priceCents == null) || (food && foodCount < 2)
            || (mode === "exact" && ticket?.status !== "available") || (mode === "next" && !batch)}>
            {mode === "next" ? "Assign next available" : "Confirm exact sale"}
          </button>
        )}
      </form>
    </section>
  );
}
