import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { SellerSearchBy, SellerTicket, SellerTickets } from "@/lib/seller-contract";
import { getSellerData } from "./seller-api";
import { errorFeedback, Notice, TicketCard, type Feedback } from "./seller-feedback";
import styles from "./seller.module.css";

type LookupState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; feedback: Feedback }
  | { kind: "found"; result: SellerTickets };

export function Segments<T extends string>({
  label, choices, value, onChange, disabled = false, navigation = false,
}: {
  label: string;
  choices: ReadonlyArray<readonly [T, string]>;
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  navigation?: boolean;
}) {
  return (
    <div role="group" aria-label={label} className={navigation ? styles.navigation : styles.segments}>
      {choices.map(([key, title]) => (
        <button key={key} type="button" aria-pressed={key === value} disabled={disabled}
          onClick={() => onChange(key)}>{title}</button>
      ))}
    </div>
  );
}

export function useTicketLookup(orgId: string) {
  const [state, setState] = useState<LookupState>({ kind: "idle" });
  const active = useRef<AbortController | null>(null);

  useEffect(() => () => active.current?.abort(), []);

  function clear() {
    active.current?.abort();
    active.current = null;
    setState({ kind: "idle" });
  }

  async function lookup(query: string, by: SellerSearchBy) {
    if (active.current || !query.trim()) return;
    const request = new AbortController();
    active.current = request;
    setState({ kind: "loading" });
    try {
      const params = new URLSearchParams({ q: query.trim(), by });
      const result = await getSellerData<SellerTickets>(`tickets?${params}`, orgId, request.signal);
      if (!request.signal.aborted) setState({ kind: "found", result });
    } catch (error) {
      if (!request.signal.aborted) setState({ kind: "error", feedback: errorFeedback(error) });
    } finally {
      if (active.current === request) active.current = null;
    }
  }

  return { state, clear, lookup };
}

export function SearchField({ id, by, value, onChange, onSubmit, busy, disabled, button }: {
  id: string;
  by: SellerSearchBy;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  busy: boolean;
  disabled: boolean;
  button: string;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!disabled && !busy) onSubmit();
  }

  return (
    <form onSubmit={submit}>
      <fieldset disabled={disabled}>
        <div className={styles.inlineField}>
          <div className={styles.field}>
            <label htmlFor={id}>{by === "code" ? "Printed ticket code" : "Buyer name"}</label>
            <input id={id} type="search" value={value} required maxLength={by === "code" ? 64 : 160}
              spellCheck={by === "buyer"} autoCapitalize={by === "code" ? "characters" : "words"}
              autoComplete="off" aria-describedby={`${id}-hint`}
              className={by === "code" ? styles.ticketEntry : undefined}
              onChange={(event) => onChange(event.currentTarget.value)} />
          </div>
          <button type="submit" className={styles.secondary} disabled={busy || !value.trim()}>{button}</button>
        </div>
        <small className={styles.subtle} id={`${id}-hint`}>
          {by === "code" ? "Copy the whole code, including any prefix (for example, A-0001)." : "Search within your event and booth access."}
        </small>
      </fieldset>
    </form>
  );
}

export function LookupResults({ state, by, compact = false, action }: {
  state: LookupState;
  by: SellerSearchBy;
  compact?: boolean;
  action?: (ticket: SellerTicket) => ReactNode;
}) {
  if (state.kind === "idle") return null;
  if (state.kind === "loading") return <Notice feedback={{ title: "Searching tickets…" }} />;
  if (state.kind === "error") return <Notice feedback={state.feedback} alert />;
  const { tickets, hasMore } = state.result;
  if (!tickets.length) return <Notice feedback={{ title: "Not found", text: by === "code" ? "Check the printed code and include its prefix if it has one." : "No accessible tickets matched that buyer name.", tone: "warning" }} />;
  if (by === "code" && (tickets.length !== 1 || hasMore)) {
    return <Notice feedback={{ title: "Ambiguous printed serial", text: "More than one ticket matches. Check the complete printed code. If it is still ambiguous, ask an admin; do not guess.", tone: "warning" }} alert />;
  }

  return (
    <div aria-live="polite">
      {hasMore && <p className={styles.subtle}>Showing the first matches. Narrow the buyer search to find other tickets.</p>}
      <ul className={styles.results} aria-label="Matching tickets">
        {tickets.map((ticket) => {
          const duplicate = tickets.some((other) => other.ticketId !== ticket.ticketId && other.code === ticket.code);
          return (
            <li key={ticket.ticketId}>
              <TicketCard ticket={ticket} compact={compact}>
                {duplicate ? <p><strong>Ambiguous printed serial. Do not void by guessing.</strong></p> : action?.(ticket)}
              </TicketCard>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
