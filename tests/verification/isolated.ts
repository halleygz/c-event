import { SQL } from "bun";

const dbPrefix = "postgresql://carnival_test:local-carnival-test@127.0.0.1:55453/carnival_verify_";
const scenarios = ["fresh", "upgrade", "mismatch"] as const;
export type Scenario = (typeof scenarios)[number];

export const appOrigin = "http://localhost:4311";
// The origin and secret must stay the same when the core-only sign-in cookie
// is subsequently used against the upgraded application.
const authSecret = "carnival-phase-one-verification-only-nonproduction-secret";

export function verificationUrl(scenario: Scenario): string {
  if (!scenarios.includes(scenario)) throw new Error("Unknown verification database");
  return `${dbPrefix}${scenario}`;
}

export function verificationEnv(scenario: Scenario): Record<string, string> & {
  DB_URL: string;
  BETTER_AUTH_URL: string;
  BETTER_AUTH_SECRET: string;
} {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  return {
    ...env,
    DB_URL: verificationUrl(scenario),
    BETTER_AUTH_URL: appOrigin,
    BETTER_AUTH_SECRET: authSecret,
  };
}

/** Call before importing any application module that reads the environment. */
export function configureVerificationProcess(scenario: Scenario): void {
  const env = verificationEnv(scenario);
  process.env.DB_URL = env.DB_URL;
  process.env.BETTER_AUTH_URL = env.BETTER_AUTH_URL;
  process.env.BETTER_AUTH_SECRET = env.BETTER_AUTH_SECRET;
}

/** Only connects to an explicitly assigned disposable database. */
export async function connectVerificationDb(scenario: Scenario): Promise<SQL> {
  const sql = new SQL(verificationUrl(scenario), { max: 1 });
  try {
    const [identity] = await sql`
      SELECT current_database() AS db, current_user AS role,
             current_setting('server_version_num') AS version
    `;
    if (
      identity?.db !== `carnival_verify_${scenario}` ||
      identity.role !== "carnival_test" ||
      identity.version !== "170012"
    ) {
      throw new Error("PostgreSQL is not the assigned 17.12 verification target");
    }
    return sql;
  } catch (error) {
    await sql.close();
    throw error;
  }
}

/** Includes DDL, ACLs and rows; excludes the dump's random psql restrict key. */
export async function dumpVerificationDb(scenario: Scenario): Promise<string> {
  const db = await connectVerificationDb(scenario);
  await db.close();
  const proc = Bun.spawn(
    [
      "podman", "exec", "--env", "PGPASSWORD=local-carnival-test",
      "carnival-isolated-postgres", "pg_dump", "--host=127.0.0.1",
      "--username=carnival_test", `--dbname=carnival_verify_${scenario}`,
      "--no-password",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [dump, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  if (code !== 0) throw new Error(`Test pg_dump failed (${code}): ${stderr}`);
  return dump.replace(/^\\(?:un)?restrict \S+\r?\n/gm, "");
}

/** Minimal cookie jar for real requests; redirects stay un-followed. */
export class VerificationHttp {
  #cookies = new Map<string, string>();

  get sessionHeaders(): Headers {
    const headers = new Headers({ Origin: appOrigin });
    if (this.#cookies.size) {
      headers.set(
        "Cookie",
        Array.from(this.#cookies, ([name, value]) => `${name}=${value}`).join("; "),
      );
    }
    return headers;
  }

  async request(
    path: string,
    json?: unknown,
    additionalHeaders: Record<string, string | null> = {},
  ): Promise<Response> {
    const url = new URL(path, appOrigin);
    if (url.origin !== appOrigin) throw new Error("Verification is loopback-only");
    const headers = this.sessionHeaders;
    if (json !== undefined) headers.set("Content-Type", "application/json");
    for (const [name, value] of Object.entries(additionalHeaders)) {
      if (value === null) headers.delete(name);
      else headers.set(name, value);
    }
    const response = await fetch(url, {
      method: json === undefined ? "GET" : "POST",
      headers,
      body: json === undefined ? undefined : JSON.stringify(json),
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    for (const raw of response.headers.getSetCookie()) {
      const [pair = ""] = raw.split(";", 1);
      const sep = pair.indexOf("=");
      if (sep < 1) continue;
      const name = pair.slice(0, sep);
      const value = pair.slice(sep + 1);
      if (!value || /(?:^|;)\s*max-age=0(?:;|$)/i.test(raw)) {
        this.#cookies.delete(name);
      } else {
        this.#cookies.set(name, value);
      }
    }
    return response;
  }

  signIn(email: string, password: string): Promise<Response> {
    return this.request("/api/auth/sign-in/email", { email, password });
  }

  getSession(): Promise<Response> {
    return this.request("/api/auth/get-session");
  }

  setActive(organizationId: string): Promise<Response> {
    return this.request("/api/auth/organization/set-active", { organizationId });
  }
}
