import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { isLocalPostgres } from "./local-test-url";

const [mode, output, ...rest] = process.argv.slice(2);
const url = process.env.CARNIVAL_TEST_DB_URL;
if (!url || !isLocalPostgres(url) || !["core", "full"].includes(mode) || !output || rest.length) {
  console.error("Set CARNIVAL_TEST_DB_URL to disposable local PostgreSQL, then run: bun run auth:generate <core|full> <output.sql>");
  process.exit(1);
}
const run = spawnSync("bun", [
  "x", "--no-install", "auth", "generate", "--config", "scripts/auth-generation-config.ts",
  "--output", resolve(output), "--yes",
], {
  stdio: "inherit",
  env: { ...process.env, DB_URL: url, CARNIVAL_SCHEMA_GENERATION: "1", CARNIVAL_GENERATION_CORE: mode === "core" ? "1" : "0" },
});
process.exit(run.status ?? 1);
