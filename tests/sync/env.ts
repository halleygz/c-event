import assert from "node:assert/strict";
import { SQL } from "bun";

/** Disposable sync-only target. Never the workspace .env database. */
export const syncDbUrl = "postgresql://carnival_test:local-carnival-test@127.0.0.1:55453/carnival_sync_local";
export const syncOrigin = "http://localhost:4322";
export const syncSecret = "carnival-phase-five-sync-only-nonproduction-secret";
export const syncPassword = "Carnival-sync-scratch-only-58!";

export const syncEnv = () => ({
  ...process.env, DB_URL: syncDbUrl, BETTER_AUTH_URL: syncOrigin, BETTER_AUTH_SECRET: syncSecret, NEXT_TELEMETRY_DISABLED: "1",
});

export async function connectSyncDb() {
  const db = new SQL(syncDbUrl, { max: 1 });
  const [who] = await db`SELECT current_database() AS db, r.rolsuper AS superuser
    FROM pg_roles r WHERE r.rolname = current_user`;
  assert.equal(who?.db, "carnival_sync_local");
  assert.equal(who?.superuser, false);
  return db;
}

/** Minimal cookie jar against the sync origin only; redirects are not followed. */
export class SyncHttp {
  readonly cookies = new Map<string, string>();

  async request(path: string, body?: unknown, extra: Record<string, string | null> = {}, method = body === undefined ? "GET" : "POST") {
    const url = new URL(path, syncOrigin);
    assert.equal(url.origin, syncOrigin);
    const headers = new Headers({ Origin: syncOrigin });
    if (this.cookies.size) headers.set("Cookie", Array.from(this.cookies, ([k, v]) => `${k}=${v}`).join("; "));
    if (body !== undefined) headers.set("Content-Type", "application/json");
    for (const [name, value] of Object.entries(extra)) {
      if (value === null) headers.delete(name);
      else headers.set(name, value);
    }
    const response = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual", signal: AbortSignal.timeout(30_000) });
    for (const raw of response.headers.getSetCookie()) {
      const [pair = ""] = raw.split(";", 1);
      const at = pair.indexOf("=");
      if (at < 1) continue;
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      if (!value || /(?:^|;)\s*max-age=0(?:;|$)/i.test(raw)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }

  async json<T = unknown>(response: Promise<Response> | Response, status: number, label: string): Promise<T> {
    const result = await response;
    const text = await result.text();
    assert.equal(result.status, status, `${label}: HTTP ${result.status} ${text.slice(0, 300)}`);
    return JSON.parse(text) as T;
  }

  async signIn(email: string, org?: string) {
    let response = await this.request("/api/auth/sign-in/email", { email, password: syncPassword });
    if (response.status === 429) {
      const seconds = Number(response.headers.get("X-Retry-After")) || 10;
      await response.body?.cancel();
      await Bun.sleep(seconds * 1000 + 200);
      response = await this.request("/api/auth/sign-in/email", { email, password: syncPassword });
    }
    await this.json(response, 200, `sign in ${email}`);
    if (org) await this.json(this.request("/api/auth/organization/set-active", { organizationId: org }), 200, `select ${org}`);
    return this;
  }
}
