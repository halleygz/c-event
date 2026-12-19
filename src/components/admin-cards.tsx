import type { ReactNode } from "react";
import type { Booth } from "@/server/admin-inventory";
import type { Field } from "./admin-form";

export function StateBadge({ active }: { active: boolean }) {
  return <span className={`badge ${active ? "badge-active" : ""}`}>{active ? "Active" : "Inactive"}</span>;
}

export function AdminHeading({ title, children }: { title: string; children: ReactNode }) {
  return <><p className="eyebrow">Event administration</p><h1>{title}</h1><p className="muted page-intro">{children}</p></>;
}

export function boothOptions(booths: Booth[], current?: string | null, optional = false) {
  const choices = booths.filter((booth) => booth.active || booth.id === current)
    .map((booth) => ({ value: booth.id, label: booth.name + (booth.active ? "" : " (inactive)") }));
  return [{ value: "", label: optional ? "No booth restriction" : "Choose a booth" }, ...choices];
}

export const activeField = (value: boolean): Field => ({ name: "active", label: "Active", type: "checkbox", value });

export function readable(value: string) {
  return value.replaceAll("_", " ").replace(/^./, (first) => first.toUpperCase());
}
