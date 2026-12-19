"use client";

import { useEffect, useRef, useState } from "react";
import type { PrizeClaim, PrizeClaims, PrizeDeskOptions, PrizePayoutReceipt, StationSearchBy } from "@/lib/station-contract";
import { actionDetails, Details, feedback, Notice, SearchBox, Segments, stationRead, styles, useStationLookup, useStationWrite, WriteNotice, type Message } from "@/components/station/client";

const modes = [["code", "Printed code"], ["buyer", "Buyer name"]] as const;
function verifyReceipt(value: unknown, intent: { body: object }): value is PrizePayoutReceipt {
  if (!value || typeof value !== "object" || !("code" in intent.body)) return false;
  const data = value as Record<string, unknown>;
  if (data.code !== intent.body.code || data.status !== "redeemed" || typeof data.claimId !== "string"
    || typeof data.actorName !== "string" || typeof data.at !== "string") return false;
  return data.rewardKind === "physical" || data.rewardKind === "food"
    || (data.rewardKind === "bonus" && typeof data.bonusCode === "string" && !!data.bonusCode && typeof data.bonusTicketId === "string");
}

function rewardDescription(claim: PrizeClaim) {
  if (claim.reward.kind === "physical") return `Physical prize: ${claim.reward.name}`;
  if (claim.reward.kind === "food") return `Food voucher: ${claim.reward.name} · ${claim.reward.boothName}`;
  return `Bonus ticket to ${claim.reward.boothName}`;
}

export function PrizeDeskScreen({ orgId }: { orgId: string }) {
  const [options, setOptions] = useState<PrizeDeskOptions | null>(null);
  const [optionsError, setOptionsError] = useState<Message | null>(null);
  const [version, setVersion] = useState(0);
  const [by, setBy] = useState<StationSearchBy>("code");
  const [query, setQuery] = useState("");
  const [batch, setBatch] = useState("");
  const [target, setTarget] = useState<PrizeClaim | null>(null);
  const targetRef = useRef<PrizeClaim | null>(null);
  const [receiptVisible, setReceiptVisible] = useState(true);
  const resultFocus = useRef<HTMLDivElement>(null);
  const lookup = useStationLookup<PrizeClaims>(orgId);
  const write = useStationWrite<PrizePayoutReceipt>((value, intent): value is PrizePayoutReceipt =>
    verifyReceipt(value, intent) && value.rewardKind === targetRef.current?.reward.kind);

  useEffect(() => {
    const controller = new AbortController();
    stationRead<PrizeDeskOptions>("prize-desk/options", orgId, controller.signal).then(setOptions).catch((error: unknown) => {
      if (!controller.signal.aborted) setOptionsError(feedback(error));
    });
    return () => controller.abort();
  }, [orgId, version]);
  useEffect(() => { if (write.state.phase === "confirmed" && receiptVisible) resultFocus.current?.focus(); }, [write.state.phase, receiptVisible]);

  function clear() { lookup.clear(); setBatch(""); setTarget(null); write.clear(); setReceiptVisible(false); }
  function find() {
    if (write.blocked) return;
    clear();
    void lookup.lookup(`prize-desk/claims?${new URLSearchParams({ by, q: query.trim() })}`);
  }
  function payout(claim: PrizeClaim) {
    write.submit("prize-desk/payouts", { code: claim.code, ...(claim.reward.kind === "bonus" ? { batchId: batch } : {}) }, () => {
      targetRef.current = claim;
      setTarget(claim);
      setReceiptVisible(true);
    });
  }

  const found = lookup.state.phase === "found" ? lookup.state.data : null;
  const ambiguous = by === "code" && !!found && (found.claims.length > 1 || found.hasMore);
  const confirmed = receiptVisible && write.state.phase === "confirmed";
  return <div className={styles.stack}>
    <section className={`${styles.panel} ${styles.stack}`} aria-labelledby="prize-lookup">
      <div><h2 id="prize-lookup">Find a claim</h2><p className={styles.muted}>Search the winning ticket, not a newly awarded bonus ticket.</p></div>
      <Segments label="Search by" choices={modes} value={by} disabled={write.blocked} onChange={(next) => { clear(); setQuery(""); setBy(next); }} />
      <SearchBox id="prize-query" by={by} value={query} setValue={(value) => { clear(); setQuery(value); }} submit={find}
        busy={lookup.state.phase === "loading"} disabled={write.blocked} />
      {lookup.state.phase === "loading" && <Notice message={{ title: "Searching claims…" }} />}
      {lookup.state.phase === "error" && <Notice alert message={lookup.state.message} />}
      {found && !found.claims.length && <Notice message={{ title: "No claim found", text: "Check the printed code or narrow the buyer search.", tone: "warning" }} />}
      {ambiguous && <Notice alert message={{ title: "Ambiguous printed serial", text: "Check the entire printed code; ask an administrator if it remains ambiguous. Do not guess.", tone: "warning" }} />}
      {found && !ambiguous && !confirmed && <>
        {found.hasMore && <p className={styles.muted}>More results exist. Narrow the buyer search.</p>}
        <ul className={styles.list} aria-label="Matching claims">{found.claims.map((claim) => {
          const duplicate = found.claims.some((other) => other.claimId !== claim.claimId && other.code === claim.code);
          const blockedTicket = claim.ticketStatus === "voided";
          const pending = claim.status === "pending" && !blockedTicket;
          const tone = pending ? "success" : "blocked";
          return <li key={claim.claimId}><article className={`${styles.card} ${styles[tone]}`} aria-label={`Claim ${claim.code}`}>
            <p><span className={styles.code}>{claim.code}</span> · <strong>{blockedTicket ? "Ticket voided" : claim.status === "pending" ? "Pending claim" : claim.status === "redeemed" ? "Already redeemed" : "Cancelled claim"}</strong></p>
            <Details rows={[
              ["Buyer", claim.buyerName], ["Source booth", claim.boothName], ["Reward", rewardDescription(claim)],
              ["Issued", actionDetails(claim.issued)], ["Last action", actionDetails(claim.lastAction)],
              ...(claim.reward.kind === "food" ? [["Kitchen status", claim.reward.kitchenStatus] as [string, string]] : []),
            ]} />
            {duplicate ? <p><strong>Ambiguous printed serial. Ask an administrator; do not guess.</strong></p>
              : pending && <>
                {claim.reward.kind === "food" && <p><strong>Food is handed over only at the kitchen after confirmed delivery.</strong></p>}
                {claim.reward.kind === "bonus" && <>
                  {!options && (optionsError ? <Notice alert message={optionsError} /> : <Notice message={{ title: "Loading printed batches…" }} />)}
                  <div className={styles.field}>
                    <label htmlFor={`batch-${claim.claimId}`}>Printed batch for {claim.code}</label>
                    <select id={`batch-${claim.claimId}`} value={target?.claimId === claim.claimId ? batch : ""} disabled={write.blocked || !options}
                      onChange={(event) => { setTarget(claim); setBatch(event.currentTarget.value); }}>
                      <option value="">Select the printed batch in hand</option>
                      {options?.batches.map((choice) => <option key={choice.id} value={choice.id}>{choice.prefix ? `${choice.prefix}-` : ""}{String(choice.startSerial).padStart(4, "0")} – {choice.prefix ? `${choice.prefix}-` : ""}{String(choice.endSerial).padStart(4, "0")}{choice.description ? ` · ${choice.description}` : ""}</option>)}
                    </select>
                  </div>
                  <button type="button" className={styles.secondary} disabled={write.blocked} onClick={() => { setBatch(""); setOptions(null); setOptionsError(null); setVersion((n) => n + 1); }}>Refresh batches</button>
                </>}
                <button type="button" className={styles.primary} disabled={write.blocked || write.state.phase === "rejected" || (claim.reward.kind === "bonus" && (target?.claimId !== claim.claimId || !batch))}
                  onClick={() => payout(claim)}>{claim.reward.kind === "food" ? "Authorize food voucher" : "Confirm prize payout"}</button>
              </>}
          </article></li>;
        })}</ul>
      </>}
    </section>
    <WriteNotice write={write} />
    {write.state.phase === "confirmed" && receiptVisible && <div className={`${styles.card} ${write.state.result.fresh ? styles.success : styles.warning}`} tabIndex={-1} ref={resultFocus} role="status">
      <h2>{write.state.result.fresh ? "Payout confirmed" : write.state.result.replayed ? "Payout already recorded" : "Delayed payout recorded"}</h2>
      <p>Winning ticket <strong className={styles.code}>{write.state.result.data.code}</strong></p>
      {write.state.result.data.rewardKind === "bonus" && <p>Bonus ticket <strong className={`${styles.code} ${styles.bigCode}`}>{write.state.result.data.bonusCode}</strong></p>}
      <p><strong>{!write.state.result.fresh ? "Do not hand out a prize or ticket based on this receipt. Verify if delivery is uncertain."
        : write.state.result.data.rewardKind === "bonus" ? `Hand out only the printed ticket marked ${write.state.result.data.bonusCode}.`
          : write.state.result.data.rewardKind === "food" ? "Food authorization recorded. Do not hand over food here; the kitchen confirms delivery."
            : `Hand over the confirmed physical prize${target ? `: ${rewardDescription(target)}` : ""}.`}</strong></p>
      <p>Recorded by {actionDetails(write.state.result.data)}</p>
      <button className={styles.secondary} onClick={() => { clear(); setQuery(""); }}>Find another claim</button>
    </div>}
  </div>;
}
