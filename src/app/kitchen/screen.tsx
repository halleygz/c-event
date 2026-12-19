"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { KitchenOrder, KitchenOrders, KitchenStatus, KitchenTransitionReceipt } from "@/lib/station-contract";
import { actionDetails, Details, feedback, Notice, stationRead, StationError, styles, useStationWrite, WriteNotice, type Message } from "@/components/station/client";
import { useOperationalSync } from "@/components/sync/provider";

const columns = [
  ["queued", "Queued"], ["preparing", "Preparing"], ["ready", "Ready"],
] as const;
const progression = { queued: "preparing", preparing: "ready", ready: "delivered" } as const;
const verbs = { queued: "Start preparing", preparing: "Mark ready", ready: "Confirm delivery" } as const;

function verifyReceipt(value: unknown, intent: { body: object }): value is KitchenTransitionReceipt {
  if (!value || typeof value !== "object" || !("orderId" in intent.body) || !("expectedStatus" in intent.body) || !("nextStatus" in intent.body)) return false;
  const data = value as Record<string, unknown>;
  return data.orderId === intent.body.orderId && data.previousStatus === intent.body.expectedStatus
    && data.status === intent.body.nextStatus && typeof data.code === "string" && !!data.code
    && typeof data.actorName === "string" && typeof data.at === "string";
}

function CancelDialog({ order, close, confirm }: { order: KitchenOrder; close: () => void; confirm: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    cancel.current?.focus();
    return () => node?.close();
  }, []);
  function dismiss() { dialog.current?.close(); close(); }
  return <dialog ref={dialog} className={styles.dialog} aria-labelledby="cancel-order-title"
    onCancel={(event) => { event.preventDefault(); dismiss(); }}>
    <h2 id="cancel-order-title">Cancel order {order.code}?</h2>
    <p>This cannot be undone. A pending food voucher claim will also be cancelled.</p>
    <div className={styles.row}>
      <button type="button" ref={cancel} className={styles.secondary} onClick={dismiss}>Keep order</button>
      <button type="button" className={styles.danger} onClick={() => { dialog.current?.close(); confirm(); }}>Confirm cancellation</button>
    </div>
  </dialog>;
}

export function KitchenScreen({ orgId }: { orgId: string }) {
  const [orders, setOrders] = useState<KitchenOrders | null>(null);
  const [error, setError] = useState<{ message: Message; transport: boolean } | null>(null);
  const [query, setQuery] = useState("");
  const [code, setCode] = useState("");
  const [version, setVersion] = useState(0);
  const [cancelling, setCancelling] = useState<KitchenOrder | null>(null);
  const [receiptVisible, setReceiptVisible] = useState(true);
  const [awaitingBoard, setAwaitingBoard] = useState(false);
  const [target, setTarget] = useState<KitchenOrder | null>(null);
  const targetRef = useRef<KitchenOrder | null>(null);
  const cancelTrigger = useRef<HTMLButtonElement | null>(null);
  const resultFocus = useRef<HTMLDivElement>(null);
  const { snapshot } = useOperationalSync();
  const write = useStationWrite<KitchenTransitionReceipt>((value, intent): value is KitchenTransitionReceipt =>
    verifyReceipt(value, intent) && value.code === targetRef.current?.code);

  useEffect(() => {
    if (write.blocked) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    async function refresh() {
      try {
        const path = code ? `kitchen/orders?${new URLSearchParams({ code })}` : "kitchen/orders";
        const data = await stationRead<KitchenOrders>(path, orgId, controller.signal);
        if (controller.signal.aborted) return;
        setOrders(data);
        setError(null);
        setAwaitingBoard(false);
        failures = 0;
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        setError({ message: feedback(error), transport: !(error instanceof StationError) || error.uncertain });
        failures = Math.min(failures + 1, 5);
      }
      timer = setTimeout(refresh, Math.min(5_000 * 2 ** failures, 60_000));
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [orgId, code, version, write.blocked, snapshot.connection]);

  useEffect(() => { if (write.state.phase === "confirmed" && receiptVisible) resultFocus.current?.focus(); }, [write.state.phase, receiptVisible]);

  const offline = snapshot.connection === "offline" || snapshot.connection === "unreachable";
  const cached = offline && !!orders && (!error || error.transport);
  const waiting = write.blocked || (!!error && !cached) || awaitingBoard || write.state.phase === "rejected";
  const confirmed = receiptVisible && write.state.phase === "confirmed";
  function transition(order: KitchenOrder, nextStatus: KitchenStatus) {
    if (waiting || confirmed) return;
    write.submit("kitchen/transitions", { orderId: order.orderId, expectedStatus: order.status, nextStatus }, () => {
      setAwaitingBoard(true);
      targetRef.current = order;
      setTarget(order);
      setReceiptVisible(true);
    }, order.code);
  }
  function search(event: FormEvent) {
    event.preventDefault();
    if (write.blocked) return;
    write.clear();
    setReceiptVisible(false);
    setOrders(null);
    setError(null);
    setCode(query.trim());
    setVersion((n) => n + 1);
  }
  function dismissReceipt() {
    write.clear();
    setReceiptVisible(false);
    setVersion((n) => n + 1);
  }
  function card(order: KitchenOrder) {
    const active = order.status === "queued" || order.status === "preparing" || order.status === "ready";
    return <article className={styles.card} aria-label={`Order ${order.code}`}>
      <p><strong className={styles.code}>{order.code}</strong> · <strong>{order.status === "ready" ? "Ready" : order.status === "preparing" ? "Preparing" : order.status === "queued" ? "Queued" : order.status === "delivered" ? "Delivered" : "Cancelled"}</strong></p>
      <Details rows={[
        ["Buyer", order.buyerName], ["Item", `${order.quantity} × ${order.itemName}`], ["Destination", order.boothName],
        ["Type", order.kind === "voucher" ? "Food prize voucher" : "Direct food sale"],
        ...(order.kind === "voucher" ? [["Prize desk", order.handoffAuthorized ? "Authorized" : `Not authorized (${order.claimStatus ?? "no claim"})`] as [string, string]] : []),
        ...(order.lastAction ? [["Last action", actionDetails(order.lastAction)] as [string, string]] : []),
      ]} />
      {order.kind === "voucher" && !order.handoffAuthorized && active && <p><strong>Do not deliver until the prize desk authorizes this voucher.</strong></p>}
      {active && <div className={styles.stack}>
        <button type="button" className={styles.primary} disabled={waiting || confirmed || (order.status === "ready" && !order.handoffAuthorized)}
          onClick={() => transition(order, progression[order.status as keyof typeof progression])}>
          {verbs[order.status as keyof typeof verbs]} {order.code}
        </button>
        <button type="button" className={styles.secondary} disabled={waiting || confirmed} onClick={(event) => { cancelTrigger.current = event.currentTarget; setCancelling(order); }}>Cancel order {order.code}</button>
      </div>}
    </article>;
  }

  return <div className={styles.stack}>
    <section className={`${styles.panel} ${styles.stack}`} aria-labelledby="kitchen-search">
      <div><h2 id="kitchen-search">Orders</h2><p className={styles.muted}>Board refreshes automatically. Food handoff requires confirmed delivery.</p></div>
      <form className={styles.search} onSubmit={search}>
        <div className={styles.field}><label htmlFor="kitchen-code">Printed ticket code (optional)</label>
          <input id="kitchen-code" type="search" className={styles.codeInput} maxLength={64} value={query} disabled={write.blocked}
            autoComplete="off" autoCapitalize="characters" placeholder="A-0001" onChange={(event) => setQuery(event.currentTarget.value)} />
        </div>
        <button className={styles.secondary} disabled={write.blocked} type="submit">Find</button>
      </form>
      {code && <button type="button" className={styles.secondary} disabled={write.blocked} onClick={() => { setQuery(""); setOrders(null); setError(null); setCode(""); setVersion((n) => n + 1); write.clear(); setReceiptVisible(false); }}>Show all open orders</button>}
      <button type="button" className={styles.secondary} disabled={write.blocked} onClick={() => { setAwaitingBoard(true); write.clear(); setVersion((n) => n + 1); }}>Refresh now</button>
      {cached ? <Notice message={{ title: "Last loaded board", text: "Orders may be out of date. Actions can be saved for sync; do not hand over food.", tone: "warning" }} />
        : error ? <Notice alert message={{ ...error.message, text: `${error.message.text ?? ""} Board may be out of date. Retrying automatically; do not hand over food.` }} />
        : !orders ? <Notice message={{ title: "Loading orders…" }} /> : <p role="status" className={styles.muted}>Live board · refreshes automatically{orders.hasMore ? " · More orders exist" : ""}</p>}
      {orders?.hasMore && <Notice message={{ title: "More orders exist", text: "This board shows the oldest open orders. Complete or narrow the search to see more.", tone: "warning" }} />}
    </section>
    <WriteNotice write={write} />
    {write.state.phase === "confirmed" && receiptVisible && <div ref={resultFocus} tabIndex={-1} role="status" className={`${styles.card} ${write.state.result.fresh ? styles.success : styles.warning}`}>
      <h2>{write.state.result.fresh ? "Kitchen action confirmed" : write.state.result.replayed ? "Action already recorded" : "Delayed kitchen action recorded"}</h2>
      <p><strong className={styles.code}>{write.state.result.data.code}</strong> · {write.state.result.data.status}</p>
      <p><strong>{!write.state.result.fresh ? write.state.result.replayed
        ? "This is a historical receipt. Do not hand over food again; verify if uncertain."
        : "Do not hand over food based on this delayed receipt; verify the current record."
        : write.state.result.data.status === "delivered" ? `Hand over the confirmed order${target ? `: ${target.quantity} × ${target.itemName}` : ""}.`
          : write.state.result.data.status === "cancelled" ? "Order cancelled. Do not hand over food."
            : "Preparation recorded. Do not hand over food until delivery is confirmed."}</strong></p>
      <p>Recorded by {actionDetails(write.state.result.data)}</p>
      <button type="button" className={styles.secondary} onClick={dismissReceipt}>Return to board</button>
    </div>}
    {!code && <div className={styles.columns}>{columns.map(([status, title]) => <section className={styles.column} key={status} aria-labelledby={`kitchen-${status}`}>
      <h2 id={`kitchen-${status}`}>{title}</h2>
      {orders?.orders.some((order) => order.status === status) ? <ul className={styles.list}>
        {orders.orders.filter((order) => order.status === status).map((order) => <li key={order.orderId}>{card(order)}</li>)}
      </ul> : <p className={styles.muted}>{orders ? "No orders." : "Loading…"}</p>}
    </section>)}</div>}
    {!!code && orders && <section className={`${styles.panel} ${styles.stack}`} aria-label="Matching orders">
      {!orders.orders.length ? <Notice message={{ title: "Order not found", text: "Check the entire printed code, including any prefix.", tone: "warning" }} />
        : <ul className={styles.list}>{orders.orders.map((order) => <li key={order.orderId}>{card(order)}</li>)}</ul>}
    </section>}
    {cancelling && <CancelDialog order={cancelling} close={() => { setCancelling(null); cancelTrigger.current?.focus(); }} confirm={() => { const order = cancelling; setCancelling(null); transition(order, "cancelled"); }} />}
  </div>;
}
