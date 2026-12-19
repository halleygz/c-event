import { Pool } from "pg";
import { readCatalog } from "./catalog";

if (!process.env.DB_URL) {
  console.error("DB_URL is required.");
  process.exit(1);
}

const pool = new Pool({ connectionString: process.env.DB_URL, connectionTimeoutMillis: 8_000 });
try {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await readCatalog(client);
    await client.query("ROLLBACK");
    console.log(JSON.stringify(result, null, 2));
  } finally {
    client.release();
  }
} catch {
  console.error("Catalog inspection failed. Check DB_URL connectivity and permissions; no credentials are logged.");
  process.exitCode = 1;
} finally {
  await pool.end();
}
