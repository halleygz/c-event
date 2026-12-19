"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQueuedWrite, type LocalWrite } from "@/components/sync/provider";
import type { SyncPath } from "@/lib/sync-queue";
import styles from "./station.module.css";

export type Tone = "success" | "warning" | "blocked" | "historical";
export type Message = { title: string; text?: string; tone?: Tone };
export type MutationResult<T> = { data: T; replayed: boolean; fresh: boolean };

export class StationError extends Error {
  constructor(readonly code: string, message: string, readonly uncertain: boolean, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function json(response: Response) {
  const result: unknown = await response.json();
  if (!isObject(result)) throw new StationError("UNCONFIRMED", "The server response could not be verified.", true);
  if (!response.ok) {
    const error = result.error;
    if (!isObject(error) || typeof error.code !== "string" || typeof error.message !== "string") {
      throw new StationError("UNCONFIRMED", "The server response could not be verified.", true);
    }
    throw new StationError(error.code, error.message, response.status >= 500 || response.status === 429,
      isObject(error.details) ? error.details : undefined);
  }
  return result;
}

export async function stationRead<T extends { orgId: string }>(path: string, orgId: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/${path}`, {
    cache: "no-store", headers: { "X-Carnival-Organization": orgId },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  });
  const body = await json(response);
  if (!isObject(body.data) || body.data.orgId !== orgId) {
    throw new StationError("ACTIVE_ORGANIZATION_CHANGED", "Reopen this station for the active event.", false);
  }
  return body.data as T;
}

export function feedback(error: unknown): Message {
  if (!(error instanceof StationError)) return { title: "Server not reached", text: "Check your connection and try again.", tone: "warning" };
  if (error.code === "WRONG_BOOTH") {
    const name = error.details?.boothName;
    return { title: "Wrong booth", text: typeof name === "string" ? `This belongs to ${name}.` : "This belongs to another booth.", tone: "warning" };
  }
  const statuses: Record<string, string> = {
    available: "Available (unsold)", sold: "Sold", in_use: "In use",
    redeemed: "Already redeemed", voided: "Voided", cancelled: "Cancelled",
  };
  const codes: Record<string, string> = {
    TICKET_NOT_FOUND: "Ticket not found", CLAIM_NOT_FOUND: "Claim not found",
    AMBIGUOUS_SERIAL: "Ambiguous printed serial", AMBIGUOUS_TICKET: "Ambiguous printed serial",
    ACTIVE_ORGANIZATION_CHANGED: "Active event changed", FORBIDDEN: "Access denied",
    UNAUTHENTICATED: "Sign-in required", BATCH_BUSY: "Batch temporarily busy",
    BATCH_EXHAUSTED: "No tickets available in this batch",
  };
  const status = error.details?.status;
  const actor = error.details?.actorName;
  const at = error.details?.at;
  const previous = [typeof actor === "string" ? actor : "", typeof at === "string" ? formatTime(at) : ""].filter(Boolean).join(" · ");
  return {
    title: (typeof status === "string" && statuses[status]) || codes[error.code] || "Request not completed",
    text: `${error.message}${previous ? ` Previous record: ${previous}.` : ""}`,
    tone: "warning",
  };
}

export function Notice({ message, alert = false }: { message: Message; alert?: boolean }) {
  return <div role={alert ? "alert" : "status"} className={`${styles.notice} ${message.tone ? styles[message.tone] : ""}`}>
    <strong>{message.title}</strong>{message.text && <p>{message.text}</p>}
  </div>;
}

export function formatTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" }).format(date);
}

export function Details({ rows }: { rows: [string, ReactNode][] }) {
  return <dl className={styles.details}>{rows.map(([label, value]) => <div key={label} style={{ display: "contents" }}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

export function Segments<T extends string>({ label, choices, value, onChange, disabled }: {
  label: string; choices: ReadonlyArray<readonly [T, string]>; value: T; onChange: (value: T) => void; disabled?: boolean;
}) {
  return <div className={styles.segments} role="group" aria-label={label}>
    {choices.map(([key, text]) => <button key={key} type="button" disabled={disabled} aria-pressed={value === key} onClick={() => onChange(key)}>{text}</button>)}
  </div>;
}

export function SearchBox({ id, by, value, setValue, submit, busy, disabled }: {
  id: string; by: "code" | "buyer"; value: string; setValue: (value: string) => void;
  submit: () => void; busy: boolean; disabled?: boolean;
}) {
  function onSubmit(event: FormEvent) { event.preventDefault(); if (!disabled && !busy && value.trim()) submit(); }
  return <form onSubmit={onSubmit}>
    <div className={styles.search}>
      <div className={styles.field}>
        <label htmlFor={id}>{by === "code" ? "Printed ticket code" : "Buyer name"}</label>
        <input id={id} type="search" value={value} disabled={disabled} required maxLength={by === "code" ? 64 : 160}
          inputMode={by === "code" ? "text" : undefined} autoCapitalize={by === "code" ? "characters" : "words"}
          autoComplete="off" spellCheck={by === "buyer"} className={by === "code" ? styles.codeInput : undefined}
          aria-describedby={`${id}-hint`} onChange={(event) => setValue(event.currentTarget.value)} />
      </div>
      <button type="submit" disabled={disabled || busy || !value.trim()} className={styles.secondary}>Find</button>
    </div>
    <small id={`${id}-hint`} className={styles.muted}>{by === "code" ? "Enter the whole printed code, including any prefix (for example A-0001)." : "Search within your permitted event and booth scope."}</small>
  </form>;
}

export function useStationLookup<T extends { orgId: string }>(orgId: string) {
  const [state, setState] = useState<{ phase: "idle" | "loading" } | { phase: "error"; message: Message } | { phase: "found"; data: T }>({ phase: "idle" });
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  function clear() {
    active.current?.abort();
    active.current = null;
    setState({ phase: "idle" });
  }
  async function lookup(path: string) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setState({ phase: "loading" });
    try {
      const data = await stationRead<T>(path, orgId, controller.signal);
      if (!controller.signal.aborted) setState({ phase: "found", data });
    } catch (error) {
      if (!controller.signal.aborted) setState({ phase: "error", message: feedback(error) });
    } finally { if (active.current === controller) active.current = null; }
  }
  return { state, clear, lookup };
}

export function actionDetails(action: { actorName: string; at: string } | null) {
  return action ? `${action.actorName} · ${formatTime(action.at)}` : "Not recorded";
}

type Intent = { path: SyncPath; body: object };
type WriteState<T> =
  | { phase: "idle" }
  | { phase: "pending" }
  | { phase: "unconfirmed"; message: Message | null }
  | { phase: "rejected"; message: Message }
  | { phase: "confirmed"; result: MutationResult<T>; path: string };

function presentWrite<T>(local: LocalWrite, path: SyncPath | null): WriteState<T> {
  if (local.phase === "sending") return { phase: "pending" };
  if (local.phase === "queued") return { phase: "unconfirmed", message: local.cause
    ? feedback(new StationError(local.cause.code, local.cause.message, true, local.cause.details)) : null };
  if (local.phase === "conflict") return { phase: "rejected", message: feedback(
    new StationError(local.cause.code, local.cause.message, false, local.cause.details)) };
  if (local.phase === "not-saved") return { phase: "rejected", message: { title: "Action not saved", text: local.message, tone: "warning" } };
  if (local.phase === "gone") return { phase: "rejected", message: { title: "Action no longer pending",
    text: "Check the current record and reconcile the outcome. Do not accept or hand over anything based on sync.", tone: "warning" } };
  if (local.phase === "confirmed" && path) return { phase: "confirmed", path, result: { ...local, data: local.data as T } };
  return { phase: "idle" };
}

export function useStationWrite<T>(verify: (data: unknown, intent: Intent) => data is T) {
  const queue = useQueuedWrite();
  const [path, setPath] = useState<SyncPath | null>(null);
  const state = presentWrite<T>(queue.state, path);
  return {
    state, blocked: state.phase === "pending" || state.phase === "unconfirmed",
    submit(path: SyncPath, body: object, accepted?: () => void, printedCode?: string) {
      queue.submit(path, body, (data) => verify(data, { path, body }), () => {
        setPath(path);
        accepted?.();
      }, printedCode);
    },
    retry: queue.retry,
    clear: () => queue.clear(),
    detach: () => queue.clear(true),
  };
}

export function WriteNotice<T>({ write }: { write: ReturnType<typeof useStationWrite<T>> }) {
  const retry = useRef<HTMLButtonElement>(null);
  const phase = write.state.phase;
  useEffect(() => { if (phase === "unconfirmed") retry.current?.focus(); }, [phase]);
  if (write.state.phase === "pending") return <Notice message={{ title: "Waiting for server confirmation…", text: "Do not accept a ticket or hand over a prize, ticket, or food." }} />;
  if (write.state.phase === "unconfirmed") return <>
    <Notice alert message={{ title: "Outcome unconfirmed", text: `${write.state.message?.text ?? "Saved for sync."} Do not accept or hand over anything. This action will retry automatically when possible.`, tone: "warning" }} />
    <button ref={retry} type="button" className={styles.primary} onClick={write.retry}>Retry same request</button>
    <button type="button" className={styles.secondary} onClick={write.detach}>Leave action queued</button>
  </>;
  if (write.state.phase === "rejected") return <Notice alert message={write.state.message} />;
  return null;
}

export { styles };
