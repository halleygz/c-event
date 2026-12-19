"use client";

import { useMemo, useState } from "react";
import type { SellerSaleReceipt, SellerVoidReceipt } from "@/lib/seller-contract";
import { useQueuedWrite, type LocalWrite } from "@/components/sync/provider";
import { SellerRequestError, verifySellerReceipt, type SellerIntent } from "./seller-api";
import { errorFeedback } from "./seller-feedback";
import { SalePanel } from "./seller-sale";
import { Segments } from "./seller-search";
import { LookupPanel } from "./seller-void";
import { isOutstanding, type WriteControls, type WriteState } from "./seller-write";

const panels = [["sale", "Sell tickets"], ["lookup", "Lookup / void"]] as const;
function sellerState(state: LocalWrite): WriteState {
  switch (state.phase) {
    case "sending": return { phase: "pending" };
    case "queued": return { phase: "unconfirmed", feedback: state.cause
      ? errorFeedback(new SellerRequestError(state.cause.code, state.cause.message, true, state.cause.details)) : null };
    case "not-saved": return { phase: "rejected", recheckTicket: false,
      feedback: { title: "Action not saved", text: state.message, tone: "warning" } };
    case "gone": return { phase: "rejected", recheckTicket: true, feedback: {
      title: "Action no longer pending", text: "Check the current ticket record and reconcile the outcome. Do not hand out a ticket or issue a refund based on sync.", tone: "warning",
    } };
    case "conflict": return { phase: "rejected", recheckTicket: true,
      feedback: errorFeedback(new SellerRequestError(state.cause.code, state.cause.message, false, state.cause.details)) };
    default: return { phase: "idle" };
  }
}

export function SellerScreen({ orgId, isAdmin }: { orgId: string; isAdmin: boolean }) {
  const [panel, setPanel] = useState<(typeof panels)[number][0]>("sale");
  const [saleVersion, setSaleVersion] = useState(0);
  const write = useQueuedWrite();
  const [kind, setKind] = useState<SellerIntent["kind"] | null>(null);
  const writeState = sellerState(write.state);
  const blocked = isOutstanding(writeState);
  const saleReceipt = useMemo(() => write.state.phase === "confirmed" && kind === "sale"
    ? { ...write.state, data: write.state.data as SellerSaleReceipt } : null, [kind, write.state]);
  const voidReceipt = useMemo(() => write.state.phase === "confirmed" && kind === "void"
    ? { ...write.state, data: write.state.data as SellerVoidReceipt } : null, [kind, write.state]);

  const writes: WriteControls = {
    state: writeState,
    submit(intent) {
      write.submit(intent.kind === "sale" ? "seller/sales" : "seller/voids", intent.body,
        (data) => verifySellerReceipt(data, intent), () => setKind(intent.kind));
    },
    retry: write.retry,
    clear: () => write.clear(),
    detach() {
      write.clear(true);
      if (kind === "sale") setSaleVersion((version) => version + 1);
    },
  };
  const idle = { ...writes, state: { phase: "idle" } } satisfies WriteControls;

  function switchPanel(choice: typeof panel) {
    if (blocked || panel === choice) return;
    // A first receipt is a one-time handoff prompt, not a saved ticket view.
    if (panel === "sale" && saleReceipt) {
      setSaleVersion((version) => version + 1);
    }
    writes.clear();
    setPanel(choice);
  }

  return (
    <>
      <Segments label="Seller station" choices={panels} value={panel} navigation disabled={blocked} onChange={switchPanel} />
      <div hidden={panel !== "sale"}>
        <SalePanel key={saleVersion} orgId={orgId} receipt={saleReceipt} clearReceipt={writes.clear} writes={panel === "sale" ? writes : idle} />
      </div>
      <div hidden={panel !== "lookup"}>
        <LookupPanel orgId={orgId} isAdmin={isAdmin} receipt={voidReceipt} clearReceipt={writes.clear} writes={panel === "lookup" ? writes : idle} />
      </div>
    </>
  );
}
