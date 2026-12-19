import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, type PoolClient } from "pg";
import { readCatalog } from "./catalog";
import { classifyAuth, MigrationPlanError } from "./auth-schema-contract";

const files = ["001_auth_core.sql", "002_auth_organization.sql", "003_operations.sql", "004_booth_pricing_scores.sql", "005_food_order_lines.sql"] as const;

async function loadMigration(file: typeof files[number]) {
  const sql = (await readFile(new URL(`../migrations/${file}`, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  const checksum = createHash("sha256").update(sql).digest("hex");
  const windowsChecksum = createHash("sha256").update(sql.replace(/\n/g, "\r\n")).digest("hex");
  return { file, sql, checksum, windowsChecksum };
}

function getCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" ? error.code : "";
}

async function queryMigration(client: PoolClient, file: Awaited<ReturnType<typeof loadMigration>>) {
  try {
    await client.query(file.sql);
  } catch (error) {
    const code = getCode(error);
    if (file.file === files[2] && code === "23505") {
      throw new MigrationPlanError("003_operations.sql: duplicate organization/user memberships prevented creating the unique membership key. Reconcile duplicates in an approved clone before retrying.");
    }
    throw new MigrationPlanError(`${file.file} failed (${/^[0-9A-Z]{5}$/.test(code) ? `SQLSTATE ${code}` : "database error"}). No changes were committed. Check schema ownership, btree_gist availability, and migration SQL on a disposable clone.`);
  }
}

export async function runMigrations(dbUrl: string, mode: "plan" | "apply" | "core-fixture") {
  const pool = new Pool({ connectionString: dbUrl, connectionTimeoutMillis: 8_000 });
  const migrations = await Promise.all(files.map(loadMigration));
  try {
    const db = await pool.connect();
    try {
      await db.query(mode === "plan" ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
      if (mode !== "plan") {
        await db.query("SET LOCAL lock_timeout = '10s'");
        await db.query("SELECT pg_catalog.pg_advisory_xact_lock(107931379, 1)");
      }
      const catalog = await readCatalog(db);
      const profile = classifyAuth(catalog);
      const opsSchema = catalog.schemas.some((s) => s.name === "carnival");
      const ledgerTable = catalog.tables.some((r) => r.schema === "carnival" && r.name === "schema_migrations" && r.kind === "r");
      if (opsSchema && !ledgerTable) {
        throw new MigrationPlanError("Schema carnival already exists without the expected migration ledger. Review ownership and provisioning; refusing to modify it.");
      }
      if (mode === "core-fixture") {
        if (profile !== "fresh" || opsSchema) throw new MigrationPlanError("Core fixture setup requires a fresh disposable database.");
        await queryMigration(db, migrations[0]);
        await db.query("COMMIT");
        return "Created a core-only Better Auth fixture.";
      }
      if (ledgerTable) {
        if (profile !== "organization") throw new MigrationPlanError("Migration ledger exists but the complete organization schema does not. Investigate drift on a clone.");
        const { rows } = await db.query<{ version: string; checksum: string }>("SELECT version, checksum FROM carnival.schema_migrations ORDER BY version");
        if (rows.length > files.length || rows.some((row, index) => row.version !== migrations[index].file || ![migrations[index].checksum, migrations[index].windowsChecksum].includes(row.checksum))) {
          throw new MigrationPlanError("Migration ledger versions/checksums do not match the checked-in migrations. Restore the applied files or design a reviewed forward migration.");
        }
        for (const name of ["staff_profiles", "booths", "catalog_items", "ticket_batches", "tickets", "prize_claims", "kitchen_orders", "ticket_events", "mutation_receipts"]) {
          if (!catalog.tables.some((t) => t.schema === "carnival" && t.name === name && t.kind === "r")) {
            throw new MigrationPlanError(`Applied operations table carnival.${name} is missing. Restore it via reviewed migration; no changes made.`);
          }
        }
        if (!catalog.keys.some((k) => k.schema === "neon_auth" && k.table_name === "member" && k.kind === "u"
          && k.validated && !k.deferrable && k.columns.join(",") === "organizationId,userId")) {
          throw new MigrationPlanError("Applied operations schema is missing the unique Better Auth membership key.");
        }
        const pending = migrations.slice(rows.length);
        if (mode === "plan") {
          await db.query("ROLLBACK");
          return pending.length ? pending.map((m) => `apply ${m.file}`).join("\n") + "\nRead-only plan, no changes made." : "Schema is up to date; nothing changed.";
        }
        for (const migration of pending) {
          await queryMigration(db, migration);
          await db.query("INSERT INTO carnival.schema_migrations (version, checksum, adopted) VALUES ($1, $2, false)", [migration.file, migration.checksum]);
        }
        await db.query("COMMIT");
        return pending.length ? `Applied ${pending.map((m) => m.file).join(", ")}.` : "Schema is up to date; nothing changed.";
      }
      const plan = [
        profile === "fresh" ? "apply" : "adopt",
        profile === "organization" ? "adopt" : "apply",
        "apply",
        "apply",
        "apply",
      ];
      const summary = migrations.map((m, index) => `${plan[index]} ${m.file}`).join("\n");
      if (mode === "plan") {
        await db.query("ROLLBACK");
        return `${summary}\nRead-only plan, no changes made. Use --apply only on an approved target.`;
      }
      for (const [index, migration] of migrations.entries()) {
        if (plan[index] === "apply") await queryMigration(db, migration);
      }
      await db.query(`CREATE TABLE carnival.schema_migrations (
        version text PRIMARY KEY, checksum text NOT NULL, adopted boolean NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
      )`);
      for (const [index, migration] of migrations.entries()) {
        await db.query("INSERT INTO carnival.schema_migrations (version, checksum, adopted) VALUES ($1, $2, $3)",
          [migration.file, migration.checksum, plan[index] === "adopt"]);
      }
      await db.query("COMMIT");
      return `${summary}\nCommitted all migrations.`;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      db.release();
    }
  } finally {
    await pool.end();
  }
}

export function migrationError(error: unknown) {
  if (error instanceof MigrationPlanError) return error.message;
  const code = getCode(error);
  return `Database migration could not finish${/^[0-9A-Z]{5}$/.test(code) ? ` (SQLSTATE ${code})` : ""}. Check DB_URL, connectivity, and database permissions; no URL or row data is logged.`;
}
