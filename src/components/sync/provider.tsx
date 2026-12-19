"use client";

import Link from "next/link";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { SyncPath, SyncScope } from "@/lib/sync-queue";
import { initialSync, SyncRunner, type SyncResult, type SyncSnapshot } from "@/lib/sync-runner";
import styles from "./sync.module.css";

type Context = { snapshot: SyncSnapshot; runner: () => SyncRunner | null };
const SyncContext = createContext<Context | null>(null);

export function useOperationalSync() {
  const context = useContext(SyncContext);
  if (!context) throw new Error("Operational writes require a server-scoped sync provider.");
  return context;
}

export function OperationalSync({ scope, children }: { scope: SyncScope; children: ReactNode }) {
  const [snapshot, setSnapshot] = useState(initialSync);
  const runner = useRef<SyncRunner | null>(null);
  const { orgId, userId } = scope;
  useEffect(() => {
    const controller = new SyncRunner({ orgId, userId }, setSnapshot);
    runner.current = controller;
    controller.start();
    return () => { controller.stop(); runner.current = null; };
  }, [orgId, userId]);
  return <SyncContext.Provider value={{ snapshot, runner: () => runner.current }}>
    <SyncStatus />
    {!snapshot.locked && children}
  </SyncContext.Provider>;
}

const connectivity = {
  checking: "Checking connection", online: "Online", offline: "Offline", unreachable: "Connection interrupted",
  expired: "Session expired", scope: "Active operator or event changed", access: "Staff access unavailable",
};

function recordedAt(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString();
}

function SyncStatus() {
  const { snapshot, runner } = useOperationalSync();
  const [message, setMessage] = useState("");
  const [working, setWorking] = useState(false);
  async function acknowledge(key: string) {
    setWorking(true);
    const removed = await runner()?.acknowledge(key);
    setMessage(removed ? "Conflict acknowledged. No server record was changed." : "Could not acknowledge. Check the active session and try again.");
    setWorking(false);
  }
  return <section id={snapshot.locked ? "main" : undefined} className={styles.status} aria-label="Operational sync">
    <div className={styles.badges} role="status">
      <strong className={snapshot.connection === "online" ? "badge badge-active" : "badge"} data-testid="sync-connectivity">{connectivity[snapshot.connection]}</strong>
      <span className="badge" data-testid="sync-pending">{snapshot.locked ? "Pending Sync (paused)" : `Pending Sync (${snapshot.pending.length})`}</span>
      {!snapshot.conflicts.length && <span className="badge">Sync Conflicts ({snapshot.locked ? "paused" : 0})</span>}
    </div>
    {snapshot.unavailable && <p className="warning">Safe sync storage or browser coordination is unavailable. Actions will not bypass the queue.</p>}
    {snapshot.locked && <p className="warning">
      Sync is paused. Pending work stays with the original operator and event.{" "}
      <Link href={snapshot.connection === "expired" ? "/sign-in" : "/operator"}>
        {snapshot.connection === "expired" ? "Sign in to resume" : "Open the active workspace"}
      </Link>
    </p>}
    {!snapshot.locked && (snapshot.pending.length > 0 || snapshot.conflicts.length > 0) && <p className={styles.help}>
      Pending or recovered actions do not authorize accepting a ticket, handing anything over, or issuing a refund.
    </p>}
    {!!snapshot.conflicts.length && <details className={styles.conflicts}>
      <summary>Sync Conflicts ({snapshot.conflicts.length})</summary>
      <p>Sync is blocked behind this conflict. A rejected attempt does not prove that an earlier timed-out attempt never committed. Check the live record and physical handoff with a supervisor before acknowledging. Acknowledging does not change the server or resubmit the action.</p>
      <ol className={styles.list}>{snapshot.conflicts.map(({ key, summary, cause, at }) => <li key={key}>
        <article aria-label={summary}>
          <h3>{summary}</h3>
          <p>{new Date(at).toLocaleString()} · Request <code>{key}</code></p>
          <p><strong>{cause.message}</strong> ({cause.code}, HTTP {cause.status})</p>
          {!!cause.details && <dl>{[
            ["code", "Printed ticket"], ["status", "Server status"], ["actorName", "Recorded by"], ["at", "Recorded at"],
            ["boothName", "Destination booth"], ["orderId", "Order"], ["claimId", "Claim"], ["batchId", "Printed batch"],
          ].map(([field, label]) => {
            const value = cause.details?.[field];
            return typeof value === "string"
              ? <div key={field}><dt>{label}</dt><dd>{field === "at" ? recordedAt(value) : value}</dd></div> : null;
          })}</dl>}
          <button type="button" className="quiet" disabled={working || snapshot.connection !== "online"}
            onClick={() => void acknowledge(key)}>Acknowledge conflict</button>
        </article>
      </li>)}</ol>
    </details>}
    {message && !snapshot.locked && <p role="status">{message}</p>}
  </section>;
}

export type LocalWrite = SyncResult | { phase: "idle" | "sending" };

/** Keeps a mounted station's duplicate-click and receipt presentation state
 * separate from the durable queue. No background data feeds handoff UI. */
export function useQueuedWrite() {
  const { snapshot, runner } = useOperationalSync();
  const [localState, setState] = useState<LocalWrite>({ phase: "idle" });
  const sending = useRef(false);
  const validator = useRef<((data: unknown) => boolean) | null>(null);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    function withdrawHandoff() {
      setState((current) => current.phase === "confirmed" && current.fresh ? { ...current, fresh: false } : current);
    }
    function checkVisibility() {
      if (document.visibilityState !== "visible") withdrawHandoff();
    }
    window.addEventListener("pagehide", withdrawHandoff);
    window.addEventListener("offline", withdrawHandoff);
    document.addEventListener("visibilitychange", checkVisibility);
    return () => {
      active.current = false;
      window.removeEventListener("pagehide", withdrawHandoff);
      window.removeEventListener("offline", withdrawHandoff);
      document.removeEventListener("visibilitychange", checkVisibility);
    };
  }, []);
  const pendingKey = localState.phase === "queued" ? localState.key : null;
  const conflict = snapshot.conflicts.find((row) => row.key === pendingKey);
  const gone = !!pendingKey && !snapshot.pending.includes(pendingKey) && !snapshot.locked
    && !snapshot.unavailable && snapshot.connection !== "checking";
  useEffect(() => {
    if (!sending.current && (gone || conflict)) validator.current = null;
  }, [gone, conflict]);
  const state: LocalWrite = conflict ? { phase: "conflict", cause: conflict.cause } : gone ? { phase: "gone" } : localState;

  async function attempt(task: () => Promise<SyncResult>) {
    sending.current = true;
    setState({ phase: "sending" });
    try {
      const result = await task();
      if (result.phase !== "queued") validator.current = null;
      if (active.current) setState(result);
    } finally {
      sending.current = false;
    }
  }
  return {
    state,
    submit(path: SyncPath, input: object, verify: (data: unknown) => boolean, accepted?: () => void, printedCode?: string) {
      const activeRunner = runner();
      if (!activeRunner || sending.current || state.phase === "queued") return;
      validator.current = verify;
      accepted?.();
      void attempt(() => activeRunner.submit(path, input, verify, printedCode));
    },
    retry() {
      const activeRunner = runner();
      if (!activeRunner || sending.current || state.phase !== "queued" || !validator.current) return;
      const { key } = state;
      const verify = validator.current;
      void attempt(() => activeRunner.retry(key, verify));
    },
    clear(detach = false) {
      if (sending.current || (state.phase === "queued" && !detach)) return;
      validator.current = null;
      setState({ phase: "idle" });
    },
  };
}
