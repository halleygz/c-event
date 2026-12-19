import { migrationError, runMigrations } from "./migrations";

const args = process.argv.slice(2);
if (!process.env.DB_URL || args.length > 1 || (args.length === 1 && args[0] !== "--apply")) {
  console.error("Set DB_URL, then run: bun run db:migrate [--apply]");
  process.exit(1);
}
try {
  console.log(await runMigrations(process.env.DB_URL, args.length ? "apply" : "plan"));
} catch (error) {
  console.error(migrationError(error));
  process.exitCode = 1;
}
