import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { runMigrations } from "../../scripts/migrations";

if (process.env.CARNIVAL_FOOD_VERIFY !== "1") throw new Error("Requires the dedicated local food verification database");
const url = "postgresql://carnival_local@127.0.0.1:55453/carnival_food_verify";
const pool = new Pool({ connectionString: url });
const identity = await pool.query("SELECT current_database() AS db, current_user AS role");
assert.deepEqual(identity.rows[0], { db: "carnival_food_verify", role: "carnival_local" });
const original = (await pool.query<{version: string; checksum: string}>("SELECT version, checksum FROM carnival.schema_migrations ORDER BY version")).rows;
assert.ok(original.length >= 3);
try {
  for (const style of ["lf", "crlf"] as const) {
    for (const row of original) {
      const text = (await readFile(new URL(`../../migrations/${row.version}`, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
      const normalized = style === "lf" ? text : text.replace(/\n/g, "\r\n");
      await pool.query("UPDATE carnival.schema_migrations SET checksum=$1 WHERE version=$2", [createHash("sha256").update(normalized).digest("hex"), row.version]);
    }
    assert.match(await runMigrations(url, "plan"), /up to date/);
  }
  await pool.query("UPDATE carnival.schema_migrations SET checksum=$1 WHERE version=$2", ["unknown-checksum", "003_operations.sql"]);
  await assert.rejects(() => runMigrations(url, "plan"), /versions\/checksums do not match/);
  console.log("PASS LF and CRLF migration ledgers accepted; unknown checksum rejected");
} finally {
  for (const row of original) await pool.query("UPDATE carnival.schema_migrations SET checksum=$1 WHERE version=$2", [row.checksum, row.version]);
  await pool.end();
}
