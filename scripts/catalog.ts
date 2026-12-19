import type { PoolClient } from "pg";

export const authTableNames = ["user", "session", "account", "verification", "organization", "member", "invitation"];

export async function readCatalog(db: PoolClient) {
  const { rows: tables } = await db.query<{ name: string; schema: string; kind: string; row_security: boolean }>(`
    SELECT c.relname AS name, n.nspname AS schema, c.relkind AS kind, c.relrowsecurity AS row_security
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp_%'
      AND ((n.nspname IN ('public', 'neon_auth', 'carnival') AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S', 'c'))
        OR (lower(c.relname) = ANY($1::text[]) AND c.relkind IN ('r', 'p', 'v', 'm', 'f')))
    ORDER BY n.nspname, c.relname`, [authTableNames]);
  const { rows: columns } = await db.query<{
    schema: string; table_name: string; name: string; data_type: string; not_null: boolean;
    has_default: boolean; default_kind: "random_uuid" | "current_timestamp" | "other" | null;
    generated: string; identity_kind: string;
  }>(`
    SELECT n.nspname AS schema, c.relname AS table_name, a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
      a.attnotnull AS not_null, a.atthasdef AS has_default,
      CASE
        WHEN d.oid IS NULL THEN NULL
        WHEN pg_catalog.pg_get_expr(d.adbin, d.adrelid) ~ '^(pg_catalog\\.)?(gen_random_uuid|uuidv4)\\(\\)$' THEN 'random_uuid'
        WHEN pg_catalog.pg_get_expr(d.adbin, d.adrelid) IN ('CURRENT_TIMESTAMP', 'now()', 'transaction_timestamp()') THEN 'current_timestamp'
        ELSE 'other'
      END AS default_kind,
      a.attgenerated AS generated, a.attidentity AS identity_kind
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
    WHERE (n.nspname = 'public' OR n.nspname = ANY($2::text[]))
      AND c.relname = ANY($1::text[]) AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY n.nspname, c.relname, a.attnum`, [authTableNames, tables.map((table) => table.schema)]);
  const { rows: keys } = await db.query<{
    schema: string; table_name: string; kind: string; columns: string[]; ref_schema: string | null;
    ref_table: string | null; ref_columns: string[]; on_delete: string;
    on_update: string; validated: boolean; deferrable: boolean;
  }>(`
    SELECT n.nspname AS schema, c.relname AS table_name, x.contype AS kind,
      ARRAY(SELECT a.attname::text FROM unnest(x.conkey) WITH ORDINALITY k(num, pos)
        JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.num ORDER BY pos) AS columns,
      rn.nspname AS ref_schema, rc.relname AS ref_table,
      ARRAY(SELECT a.attname::text FROM unnest(x.confkey) WITH ORDINALITY k(num, pos)
        JOIN pg_catalog.pg_attribute a ON a.attrelid = rc.oid AND a.attnum = k.num ORDER BY pos) AS ref_columns,
      x.confdeltype AS on_delete, x.confupdtype AS on_update, x.convalidated AS validated, x.condeferrable AS deferrable
    FROM pg_catalog.pg_constraint x JOIN pg_catalog.pg_class c ON c.oid = x.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_class rc ON rc.oid = x.confrelid
    LEFT JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
    WHERE (n.nspname = 'public' OR n.nspname = ANY($2::text[])) AND c.relname = ANY($1::text[])
    ORDER BY n.nspname, c.relname, x.conname`, [authTableNames, tables.map((table) => table.schema)]);
  const { rows: indexes } = await db.query<{
    schema: string; table_name: string; name: string; is_unique: boolean; is_valid: boolean;
    is_partial: boolean; has_expression: boolean; columns: string[];
  }>(`
    SELECT n.nspname AS schema, t.relname AS table_name, c.relname AS name, i.indisunique AS is_unique,
      i.indisvalid AS is_valid, i.indpred IS NOT NULL AS is_partial, i.indexprs IS NOT NULL AS has_expression,
      ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY k(num, pos)
        JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.num
        WHERE k.pos <= i.indnkeyatts ORDER BY pos) AS columns
    FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_class t ON t.oid = i.indrelid JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE (n.nspname = 'public' OR n.nspname = ANY($2::text[])) AND t.relname = ANY($1::text[])
    ORDER BY n.nspname, t.relname, c.relname`, [authTableNames, tables.map((table) => table.schema)]);
  const { rows: schemas } = await db.query<{ name: string }>(`
    SELECT nspname AS name FROM pg_catalog.pg_namespace WHERE nspname IN ('neon_auth', 'carnival') ORDER BY nspname`);
  return { schemas, tables, columns, keys, indexes };
}

export type Catalog = Awaited<ReturnType<typeof readCatalog>>;
