import { isLocalPostgres } from "./local-test-url";
import { migrationError, runMigrations } from "./migrations";

const args = process.argv.slice(2);
const url = process.env.CARNIVAL_TEST_DB_URL;
if (!url || !isLocalPostgres(url) || args.length > 1 || (args.length === 1 && args[0] !== "--core-only")) {
  console.error("Set CARNIVAL_TEST_DB_URL to disposable local PostgreSQL, then run: bun run db:test:setup [--core-only]");
  process.exit(1);
}
try {
  console.log(await runMigrations(url, args.length ? "core-fixture" : "apply"));
} catch (error) {
  console.error(migrationError(error));
  process.exitCode = 1;
}
