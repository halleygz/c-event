import { useEffect, useRef } from "react";
import type { SellerIntent } from "./seller-api";
import { Notice, type Feedback } from "./seller-feedback";
import styles from "./seller.module.css";

export type WriteState =
  | { phase: "idle" }
  | { phase: "pending" }
  | { phase: "unconfirmed"; feedback: Feedback | null }
  | { phase: "rejected"; feedback: Feedback; recheckTicket: boolean };

export type WriteControls = {
  state: WriteState;
  submit: (intent: SellerIntent) => void;
  retry: () => void;
  clear: () => void;
  detach: () => void;
};

export function isOutstanding(state: WriteState) {
  return state.phase === "pending" || state.phase === "unconfirmed";
}

export function WriteFeedback({ state, retry, detach, kind }: {
  state: WriteState;
  retry: () => void;
  detach: () => void;
  kind: SellerIntent["kind"];
}) {
  const retryButton = useRef<HTMLButtonElement>(null);
  const phase = state.phase;
  useEffect(() => {
    if (phase === "unconfirmed") retryButton.current?.focus();
  }, [phase]);

  if (state.phase === "idle") return null;
  if (state.phase === "rejected") return <Notice feedback={state.feedback} alert />;
  const safetyText = kind === "sale" ? "Do not hand out a ticket." : "Do not treat this ticket as voided or issue a refund.";
  if (state.phase === "pending") return <Notice feedback={{ title: "Waiting for server confirmation…", text: safetyText }} />;
  return (
    <>
      <Notice feedback={{
        title: "Outcome unconfirmed",
        text: `${safetyText} ${state.feedback?.text ? `${state.feedback.text} ` : ""}Saved for sync. This action will retry automatically when possible.`,
        tone: "warning",
      }} alert />
      <button ref={retryButton} className={styles.primary} type="button" onClick={retry}>Retry same {kind}</button>
      <button className={styles.secondary} type="button" onClick={detach}>Leave action queued</button>
    </>
  );
}
