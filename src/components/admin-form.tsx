"use client";

import { startTransition, useId, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { runAdminAction } from "@/app/admin/actions";
import type { AdminResource } from "@/server/admin-inventory";

type Option = { value: string; label: string; disabled?: boolean };
type SaveResult = { ok: boolean; message: string; retryable?: boolean };
export type Field = {
  name: string; label: string; type?: "text" | "email" | "password" | "number" | "checkbox" | "select" | "textarea";
  value?: string | number | boolean | null; options?: Option[]; required?: boolean;
  min?: number; max?: number; minLength?: number; maxLength?: number; hint?: string; pattern?: string; nullable?: boolean;
};

async function provisionAccount(orgId: string, key: string, body: object): Promise<SaveResult> {
  // Next dev can print server action arguments. Credential values only travel in the JSON API body.
  const response = await fetch("/api/admin/staff", {
    method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key, "X-Carnival-Organization": orgId },
    body: JSON.stringify(body),
  });
  if (response.ok) return { ok: true, message: "Created successfully." };
  const result = await response.json();
  return { ok: false, message: result.error.message, retryable: response.status >= 500 };
}

export function AdminForm({ orgId, resource, name, fields, submit, target = [], fixed = {}, reset = false, danger = false }: {
  orgId: string; resource: AdminResource; name: string; fields: Field[]; submit: string; target?: string[];
  fixed?: Record<string, string>; reset?: boolean; danger?: boolean;
}) {
  const router = useRouter();
  const formId = useId();
  const submitting = useRef(false);
  const retry = useRef<{ payload: string; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    const form = event.currentTarget;
    const data = new FormData(form);
    const body: Record<string, string | number | boolean | null> = { ...fixed };
    for (const field of fields) {
      const value = data.get(field.name);
      body[field.name] = field.type === "checkbox" ? value !== null
        : field.nullable && value === "" ? null
        : field.type === "number" ? Number(value)
        : String(value ?? "");
    }
    const payload = JSON.stringify(body);
    const key = retry.current?.payload === payload ? retry.current.key : crypto.randomUUID();
    retry.current = { payload, key };
    setBusy(true);
    setFeedback(null);
    startTransition(async () => {
      try {
        const result = resource === "staff" && body.mode === "provision"
          ? await provisionAccount(orgId, key, body) : await runAdminAction({ resource, target, orgId, key }, body);
        setFeedback(result);
        if (!result.retryable) retry.current = null;
        if (result.ok) {
          if (reset) form.reset();
          router.refresh();
        }
      } catch {
        setFeedback({ ok: false, message: "Could not confirm the result. Retry this form without changing its values." });
      } finally {
        submitting.current = false;
        setBusy(false);
      }
    });
  }
  return (
    <form className="admin-form" aria-label={name} method="post" onSubmit={handleSubmit}>
      <fieldset disabled={busy}>
        <div className="field-grid">
          {fields.map((field) => {
            const id = `${formId}-${field.name}`;
            const common = { id, name: field.name, required: field.required, "aria-describedby": field.hint ? `${id}-hint` : undefined };
            const value = typeof field.value === "boolean" ? "" : field.value ?? "";
            return (
              <div className="form-field" key={field.name}>
                {field.type === "checkbox" ? (
                  <label className="checkbox"><input {...common} type="checkbox" defaultChecked={Boolean(field.value)} />{field.label}</label>
                ) : <>
                  <label htmlFor={id}>{field.label}</label>
                  {field.type === "select"
                    ? <select {...common} defaultValue={value}>
                      {field.options?.map((option) => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
                    </select>
                    : field.type === "textarea"
                      ? <textarea {...common} defaultValue={value} maxLength={field.maxLength} rows={2} />
                      : <input {...common} type={field.type ?? "text"} defaultValue={value}
                        min={field.min} max={field.max} minLength={field.minLength} maxLength={field.maxLength} pattern={field.pattern}
                        autoComplete={field.type === "password" ? "new-password" : undefined} />}
                </>}
                {field.hint && <small id={`${id}-hint`} className="muted">{field.hint}</small>}
              </div>
            );
          })}
        </div>
        <button type="submit" className={danger ? "danger" : undefined}>{busy ? "Saving…" : submit}</button>
      </fieldset>
      {feedback && <p className={feedback.ok ? "success" : "error"} role={feedback.ok ? "status" : "alert"}>{feedback.message}</p>}
    </form>
  );
}
