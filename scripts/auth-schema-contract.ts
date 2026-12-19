import { AUTH_SCHEMA } from "../src/server/auth-config";
import type { Catalog } from "./catalog";

export class MigrationPlanError extends Error {}

export const coreTables = ["user", "session", "account", "verification"];
const orgTables = ["organization", "member", "invitation"];
const authTables = [...coreTables, ...orgTables];
type Column = [type: string, notNull: boolean, defaultKind?: "random_uuid" | "current_timestamp"];
const uuid: Column = ["uuid", true];
const text: Column = ["text", true];
const optText: Column = ["text", false];
const timestamp: Column = ["timestamp with time zone", true];
const optTimestamp: Column = ["timestamp with time zone", false];
const defaults: Record<string, Column> = { id: ["uuid", true, "random_uuid"] };
const withCreatedAt = { createdAt: ["timestamp with time zone", true, "current_timestamp"] satisfies Column };
const shape: Record<string, Record<string, Column>> = {
  user: { ...defaults, ...withCreatedAt, name: text, email: text, emailVerified: ["boolean", true], image: optText, updatedAt: timestamp },
  session: {
    ...defaults, ...withCreatedAt, expiresAt: timestamp, token: text, updatedAt: timestamp,
    ipAddress: optText, userAgent: optText, userId: uuid,
  },
  account: {
    ...defaults, ...withCreatedAt, accountId: text, providerId: text, userId: uuid, accessToken: optText,
    refreshToken: optText, idToken: optText, accessTokenExpiresAt: optTimestamp, refreshTokenExpiresAt: optTimestamp,
    scope: optText, password: optText, updatedAt: timestamp,
  },
  verification: { ...defaults, ...withCreatedAt, identifier: text, value: text, expiresAt: timestamp, updatedAt: timestamp },
  organization: { ...defaults, name: text, slug: text, logo: optText, metadata: optText, createdAt: timestamp },
  member: { ...defaults, organizationId: uuid, userId: uuid, role: text, createdAt: timestamp },
  invitation: {
    ...defaults, organizationId: uuid, email: text, role: optText, status: text,
    expiresAt: timestamp, createdAt: timestamp, inviterId: uuid,
  },
};
const acceptedExtras: Record<string, Record<string, Column>> = {
  user: { role: optText, banned: ["boolean", false], banReason: optText, banExpires: optTimestamp },
  session: { impersonatedBy: optText },
};
const foreignKeys: Record<string, Record<string, string>> = {
  session: { userId: "user" }, account: { userId: "user" },
  member: { organizationId: "organization", userId: "user" },
  invitation: { organizationId: "organization", inviterId: "user" },
};
const uniqueKeys: Record<string, string> = { user: "email", session: "token", organization: "slug" };
const requiredLookupIndexes: Record<string, string[]> = {
  session: ["userId"], account: ["userId"], verification: ["identifier"],
  member: ["organizationId", "userId"], invitation: ["organizationId", "email"],
};

export function classifyAuth(catalog: Catalog): "fresh" | "core" | "organization" {
  const authRelations = catalog.tables.filter((t) => t.schema === AUTH_SCHEMA && authTables.includes(t.name));
  const elsewhere = catalog.tables.filter((t) => t.schema !== AUTH_SCHEMA && authTables.includes(t.name.toLowerCase()));
  const wrongCase = catalog.tables.filter((t) => t.schema === AUTH_SCHEMA && !authTables.includes(t.name) && authTables.includes(t.name.toLowerCase()));
  if (elsewhere.length || wrongCase.length) {
    throw new MigrationPlanError(`Found look-alike auth tables outside the configured exact names: ${
      [...elsewhere, ...wrongCase].map((t) => `${t.schema}.${t.name}`).join(", ")
    }. Select the intended database/schema or prepare an explicit reviewed conversion; no parallel identity tables will be created.`);
  }
  if (!authRelations.length) return "fresh";

  const problems: string[] = [];
  const columns = catalog.columns.filter((c) => c.schema === AUTH_SCHEMA);
  const keys = catalog.keys.filter((c) => c.schema === AUTH_SCHEMA);
  const indexes = catalog.indexes.filter((c) => c.schema === AUTH_SCHEMA);
  const populatedOrgShape = orgTables.some((name) => authRelations.some((r) => r.name === name))
    || columns.some((c) => c.table_name === "session" && c.name === "activeOrganizationId");
  for (const name of populatedOrgShape ? authTables : coreTables) {
    const table = authRelations.find((r) => r.name === name);
    if (!table) {
      problems.push(`missing table ${AUTH_SCHEMA}.${name}`);
      continue;
    }
    if (table.kind !== "r" || table.row_security) problems.push(`${name} must be a regular table without RLS`);
    const expected = name === "session" && populatedOrgShape
      ? { ...shape[name], activeOrganizationId: optText } : shape[name];
    const actual = columns.filter((c) => c.table_name === name);
    for (const [columnName, [type, notNull, defaultKind]] of Object.entries({
      ...expected,
      ...Object.fromEntries(Object.entries(acceptedExtras[name] ?? {}).filter(([col]) => actual.some((c) => c.name === col))),
    })) {
      const column = actual.find((c) => c.name === columnName);
      const want = `${type}${notNull ? " NOT NULL" : " nullable"}${defaultKind ? ` with ${defaultKind} default` : ""}`;
      if (!column) problems.push(`${name}.${columnName}: missing (expected ${want})`);
      else if (type !== column.data_type || notNull !== column.not_null || (defaultKind && column.default_kind !== defaultKind)
        || column.generated || column.identity_kind) {
        problems.push(`${name}.${columnName}: expected ${want}; found ${column.data_type}${column.not_null ? " NOT NULL" : " nullable"}${column.default_kind ? ` with ${column.default_kind} default` : ""}${column.generated || column.identity_kind ? " (generated/identity)" : ""}`);
      }
    }
    for (const c of actual) {
      if (!Object.hasOwn(expected, c.name) && !Object.hasOwn(acceptedExtras[name] ?? {}, c.name)) {
        problems.push(`${name}.${c.name}: unexpected column; review compatibility explicitly`);
      }
    }
    const tableKeys = keys.filter((k) => k.table_name === name);
    const allowed = new Set<typeof tableKeys[number]>();
    for (const [kind, cols] of [["p", "id"], ...(uniqueKeys[name] ? [["u", uniqueKeys[name]]] : [])]) {
      const key = tableKeys.find((k) => k.validated && !k.deferrable && k.kind === kind && k.columns.join(",") === cols);
      if (!key) problems.push(`${name}: missing ${kind === "p" ? "primary" : "unique"} key (${cols})`);
      else allowed.add(key);
    }
    for (const [column, ref] of Object.entries(foreignKeys[name] ?? {})) {
      const key = tableKeys.find((k) => k.validated && !k.deferrable && k.kind === "f" && k.columns.join(",") === column
        && k.ref_schema === AUTH_SCHEMA && k.ref_table === ref && k.ref_columns.join(",") === "id" && k.on_delete === "c" && k.on_update === "a");
      if (!key) problems.push(`${name}: missing FK (${column}) to ${AUTH_SCHEMA}.${ref}(id) ON DELETE CASCADE`);
      else allowed.add(key);
    }
    for (const k of tableKeys) {
      if (!allowed.has(k) && k.kind !== "n" && !(name === "member" && k.kind === "u" && k.validated
        && !k.deferrable && k.columns.join(",") === "organizationId,userId")) {
        problems.push(`${name}: unexpected or incompatible key type ${k.kind} (${k.columns.join(", ")})`);
      }
    }
    for (const column of requiredLookupIndexes[name] ?? []) {
      if (!indexes.some((i) => i.table_name === name && i.is_valid && !i.is_partial && !i.has_expression && i.columns[0] === column)) {
        problems.push(`${name}: missing usable index starting with (${column})`);
      }
    }
  }
  if (problems.length) {
    throw new MigrationPlanError(`Better Auth schema is incompatible at ${AUTH_SCHEMA}:\n- ${
      problems.join("\n- ")
    }\nUse db:inspect and compare to migrations/001_auth_core.sql and 002_auth_organization.sql. Prepare a reviewed repair on a clone; no automatic type conversion or partial-plugin repair is attempted.`);
  }
  return populatedOrgShape ? "organization" : "core";
}
