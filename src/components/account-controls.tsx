"use client";

import { useRef, useState, type FormEvent } from "react";
import { authClient } from "@/lib/auth-client";
import { notifySyncAccountChange } from "@/lib/sync-queue";

type Task = () => Promise<{ error?: { message?: string } | null }>;

function useAccountTask() {
  const active = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const run = async (task: Task, destination: string, failure: string) => {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setMessage("");
    try {
      const result = await task();
      if (!result.error) {
        notifySyncAccountChange();
        window.location.replace(destination);
        return;
      }
      setMessage(failure);
    } catch {
      setMessage("Could not reach Carnival. Check your connection and try again.");
    }
    active.current = false;
    setBusy(false);
  };
  return { busy, message, run };
}

export function SignInForm() {
  const { busy, message, run } = useAccountTask();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(() => authClient.signIn.email({
      email: String(form.get("email")).trim().toLowerCase(), password: String(form.get("password")),
    }), "/operator", "Sign-in failed. Check your email and password and try again.");
  }
  return (
    <form className="stack" method="post" onSubmit={submit} aria-label="Sign in">
      <label>Email<input name="email" type="email" autoComplete="username" maxLength={254} required /></label>
      <label>Password<input name="password" type="password" autoComplete="current-password" maxLength={128} required /></label>
      <button disabled={busy} type="submit">{busy ? "Signing in…" : "Sign in"}</button>
      {message && <p className="error" role="alert">{message}</p>}
    </form>
  );
}

export function OrganizationPicker({ organizations, activeId }: {
  organizations: { id: string; name: string; slug: string }[]; activeId: string | null;
}) {
  const { busy, message, run } = useAccountTask();
  return (
    <div>
      <ul className="organization-list">
        {organizations.map((org) => (
          <li key={org.id}>
            <div><strong>{org.name}</strong><small>{org.slug}{activeId === org.id ? " · Currently selected" : ""}</small></div>
            <button type="button" disabled={busy} aria-label={`Select ${org.name}`} onClick={() =>
              void run(() => authClient.organization.setActive({ organizationId: org.id }), "/operator",
                "Could not select that organization. Refresh the list and try again.")}>
              Select
            </button>
          </li>
        ))}
      </ul>
      {busy && <p role="status">Selecting organization…</p>}
      {message && <p className="error" role="alert">{message}</p>}
    </div>
  );
}

export function SignOutButton() {
  const { busy, message, run } = useAccountTask();
  return (
    <div className="account-action">
      <button className="quiet" type="button" disabled={busy} onClick={() =>
        void run(() => authClient.signOut(), "/sign-in", "Could not sign out. Try again.")}>
        {busy ? "Signing out…" : "Sign out"}
      </button>
      {message && <p className="error" role="alert">{message}</p>}
    </div>
  );
}
