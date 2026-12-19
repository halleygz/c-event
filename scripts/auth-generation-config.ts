import { betterAuth } from "better-auth";
import { Pool } from "pg";
import { authOptions, organizationOptions } from "../src/server/auth-config";

if (!process.env.DB_URL || process.env.CARNIVAL_SCHEMA_GENERATION !== "1") {
  throw new Error("Use bun run auth:generate with an explicitly selected disposable PostgreSQL database.");
}

const pool = new Pool({ connectionString: process.env.DB_URL, allowExitOnIdle: true });
export const auth = betterAuth({
  ...authOptions(pool, "http://localhost:3000", "cli-schema-only-not-a-runtime-secret-02"),
  plugins: process.env.CARNIVAL_GENERATION_CORE === "1" ? [] : [organizationOptions()],
});
