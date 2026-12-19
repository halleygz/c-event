"use client";

import { useEffect, useRef, useState } from "react";
import type { BoothClaimReceipt, BoothOptions, BoothTicket, BoothTicketReceipt, BoothTickets, StationSearchBy } from "@/lib/station-contract";
import type { SyncPath } from "@/lib/sync-queue";
import { actionDetails, Details, feedback, Notice, SearchBox, Segments, stationRead, styles, useStationLookup, useStationWrite, WriteNotice, type Message } from "@/components/station/client";

const searchModes = [["code", "Printed code"], ["buyer", "Buyer name"]] as const;
type Receipt = BoothTicketReceipt | BoothClaimReceipt;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object";

function verifyReceipt(value: unknown, intent: { body: object; path: string }): value is Receipt {
  if (!object(value) || !object(intent.body)) return false;
  return (intent.path !== "booth/claims" || (typeof value.claimId === "string" && value.claimStatus === "pending"))
    && typeof value.ticketId === "string" && value.code === intent.body.code && value.boothId === intent.body.boothId
    && (value.status === "in_use" || value.status === "redeemed") && typeof value.actorName === "string"
    && typeof value.at === "string";
}

const statusLabels = {
  available: "Available (unsold)", sold: "Valid — sold", in_use: "In use",
  redeemed: "Already redeemed", voided: "Voided",
} as const;

export function BoothScreen({ orgId }: { orgId: string }) {
  const [options, setOptions] = useState<BoothOptions | null>(null);
  const [optionsError, setOptionsError] = useState<Message | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [boothId, setBooth] = useState("");
  const [by, setBy] = useState<StationSearchBy>("code");
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState<BoothTicket | null>(null);
  const [reward, setReward] = useState("");
  const [receiptVisible, setReceiptVisible] = useState(true);
  const resultFocus = useRef<HTMLDivElement>(null);
  const lookup = useStationLookup<BoothTickets>(orgId);
  const write = useStationWrite<Receipt>(verifyReceipt);

  useEffect(() => {
    const controller = new AbortController();
    stationRead<BoothOptions>("booth/options", orgId, controller.signal).then(setOptions).catch((error: unknown) => {
      if (!controller.signal.aborted) setOptionsError(feedback(error));
    });
    return () => controller.abort();
  }, [orgId, refresh]);
  useEffect(() => { if (write.state.phase === "confirmed" && receiptVisible) resultFocus.current?.focus(); }, [write.state.phase, receiptVisible]);

  const selected = options?.boothId ?? boothId;
  const booth = options?.booths.find((choice) => choice.id === selected);
  const locked = write.blocked;
  const stale = write.state.phase === "rejected";

  function clear() { lookup.clear(); setTarget(null); setReward(""); write.clear(); setReceiptVisible(false); }
  function find() {
    if (!selected || locked) return;
    clear();
    const params = new URLSearchParams({ boothId: selected, by, q: query.trim() });
    void lookup.lookup(`booth/tickets?${params}`);
  }
  function doWrite(path: SyncPath, body: object) { write.submit(path, body, () => setReceiptVisible(true)); }

  const found = lookup.state.phase === "found" ? lookup.state.data : null;
  const ambiguous = by === "code" && !!found && (found.hasMore || found.tickets.length > 1);
  const confirmed = write.state.phase === "confirmed" && receiptVisible;
  const currentTarget = !confirmed && target && found?.tickets.find((ticket) => ticket.ticketId === target.ticketId) ? target : null;

  return <div className={styles.stack}>
    <section className={`${styles.panel} ${styles.stack}`} aria-labelledby="booth-lookup">
      <div><h2 id="booth-lookup">Find a ticket</h2><p className={styles.muted}>Choose your booth, then enter the printed code or search by buyer.</p></div>
      {!options && (optionsError ? <><Notice message={optionsError} alert /><button className={styles.secondary} onClick={() => { setOptionsError(null); setRefresh((n) => n + 1); }}>Retry loading booth options</button></> : <Notice message={{ title: "Loading booth options…" }} />)}
      {options && !options.booths.length && <Notice message={{ title: "No active playable booths", text: "Ask an administrator about your booth access.", tone: "warning" }} />}
      {options && <div className={styles.field}>
        <label htmlFor="booth-select">Your booth</label>
        <select id="booth-select" value={selected} disabled={locked || !!options.boothId} onChange={(event) => { clear(); setBooth(event.currentTarget.value); }}>
          <option value="">Select your booth</option>
          {options.booths.map((choice) => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
        </select>
        {options.boothId && <small>Assigned booth</small>}
      </div>}
      <Segments label="Search by" choices={searchModes} value={by} disabled={locked} onChange={(next) => { clear(); setQuery(""); setBy(next); }} />
      <SearchBox id="booth-query" by={by} value={query} setValue={(value) => { clear(); setQuery(value); }} submit={find}
        disabled={locked || !booth} busy={lookup.state.phase === "loading"} />
      {by === "code" && <details className={styles.padDisclosure}><summary>Number pad</summary>
        <div role="group" aria-label="Ticket number pad" className={styles.keypad}>
          {["1", "2", "3", "4", "5", "6", "7", "8", "9", "Clear", "0", "Backspace"].map((key) => <button
            key={key} type="button" className={styles.secondary} disabled={locked || !booth}
            aria-label={key === "Clear" ? "Clear ticket code" : key === "Backspace" ? "Delete last character" : `Digit ${key}`}
            onClick={() => { clear(); setQuery((old) => key === "Clear" ? "" : key === "Backspace" ? old.slice(0, -1) : `${old}${key}`.slice(0, 64)); }}>{key === "Backspace" ? "Delete" : key}</button>)}
        </div>
        <small className={styles.muted}>Type any prefix in the code field before using the number pad.</small>
      </details>}
      {lookup.state.phase === "loading" && <Notice message={{ title: "Searching tickets…" }} />}
      {lookup.state.phase === "error" && <Notice message={lookup.state.message} alert />}
      {found && !found.tickets.length && <Notice message={{ title: "Not found", text: "Check the complete printed code or try another buyer name.", tone: "warning" }} />}
      {ambiguous && <Notice alert message={{ title: "Ambiguous printed serial", text: "Check the entire printed code. Ask an administrator if the code is still ambiguous; do not guess.", tone: "warning" }} />}
      {found && !ambiguous && !confirmed && <>
        {found.hasMore && <p className={styles.muted}>More results exist. Narrow the buyer search.</p>}
        <ul className={styles.list} aria-label="Matching tickets">{found.tickets.map((ticket) => {
          const duplicate = found.tickets.some((other) => other.ticketId !== ticket.ticketId && other.code === ticket.code);
          const tone = ticket.status === "sold" ? "success" : ticket.status === "in_use" ? "warning" : "blocked";
          return <li key={ticket.ticketId}><article className={`${styles.card} ${styles[tone]}`} aria-label={`Ticket ${ticket.code}`}>
            <p><span className={styles.code}>{ticket.code}</span> · <strong>{statusLabels[ticket.status]}</strong></p>
            <Details rows={[
              ...(ticket.buyerName ? [["Buyer", ticket.buyerName] as [string, string]] : []),
              ...(ticket.boothName ? [["Booth", ticket.boothName] as [string, string]] : []),
              ...(ticket.lastAction ? [["Previous action", actionDetails(ticket.lastAction)] as [string, string]] : []),
              ...(ticket.claimStatus ? [["Claim", ticket.claimStatus] as [string, string]] : []),
            ]} />
            {duplicate ? <p><strong>Ambiguous printed serial. Ask an administrator; do not guess.</strong></p>
              : ticket.status === "sold" ? <button type="button" className={styles.primary} disabled={locked || stale} onClick={() => doWrite("booth/check-ins", { boothId: selected, code: ticket.code })}>Check in {ticket.code}</button>
              : ticket.status === "in_use" && booth?.hasPrizes ? <div className={styles.row}>
                <button type="button" className={styles.secondary} disabled={locked || stale} onClick={() => { write.clear(); setTarget(ticket); }}>Issue claim for {ticket.code}</button>
                <button type="button" className={styles.secondary} disabled={locked || stale} onClick={() => doWrite("booth/complete", { boothId: selected, code: ticket.code })}>Complete without prize</button>
              </div> : null}
          </article></li>;
        })}</ul>
      </>}
    </section>
    {currentTarget && options && <section className={`${styles.panel} ${styles.stack}`} aria-labelledby="booth-reward">
      <div><h2 id="booth-reward">Issue prize claim</h2><p>Winning ticket <strong>{currentTarget.code}</strong>. Choose the actual reward.</p></div>
      <div className={styles.field}><label htmlFor="booth-reward-choice">Reward</label>
        <select id="booth-reward-choice" value={reward} disabled={locked} onChange={(event) => setReward(event.currentTarget.value)}>
          <option value="">Select a reward</option>
          <optgroup label="Physical prizes and food vouchers">
            {options.catalogItems.map((item) => <option key={item.id} value={`item:${item.id}`}>{item.name} · {item.boothName} ({item.category})</option>)}
          </optgroup>
          <optgroup label="Bonus ticket destinations">
            {options.bonusBooths.map((item) => <option key={item.id} value={`bonus:${item.id}`}>{item.name}</option>)}
          </optgroup>
        </select>
        <small>Food is collected from the kitchen only after prize desk authorization and confirmed kitchen delivery.</small>
      </div>
      <button className={styles.primary} disabled={locked || stale || !reward} onClick={() => {
        const [kind, id] = reward.split(":");
        if (kind !== "item" && kind !== "bonus") return;
        doWrite("booth/claims", { boothId: selected, code: currentTarget.code, reward: kind === "item" ? { kind: "catalog", catalogItemId: id } : { kind: "bonus", boothId: id } });
      }}>Confirm prize claim</button>
    </section>}
    <WriteNotice write={write} />
    {write.state.phase === "confirmed" && receiptVisible && <div className={`${styles.card} ${write.state.result.fresh ? styles.success : styles.warning}`} ref={resultFocus} tabIndex={-1} role="status">
      <h2>{write.state.result.fresh ? "Action confirmed" : write.state.result.replayed ? "Action already recorded" : "Delayed action recorded"}</h2>
      <p className={styles.code}>{write.state.result.data.code}</p>
      <p>{!write.state.result.fresh ? "This receipt is not permission to accept a ticket or perform a handoff. Verify the current record."
        : "claimId" in write.state.result.data ? "Prize claim recorded. Send the guest to the prize desk; do not hand out the reward here."
          : write.state.path === "booth/check-ins" ? "Check-in confirmed. Accept only this ticket."
            : "Ticket use completed. Do not accept another ticket based on this receipt."}</p>
      <p>Recorded by {actionDetails(write.state.result.data)}</p>
      <button className={styles.secondary} onClick={() => { clear(); setQuery(""); }}>Find another ticket</button>
    </div>}
  </div>;
}
