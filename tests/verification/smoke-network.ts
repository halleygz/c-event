import assert from "node:assert/strict";
import type { BrowserContext, Request, Route } from "playwright";
import type { SQL } from "bun";
import { smokeOrigin } from "./isolated";
import { waitFor } from "./runner";

export type ObservedWrite = {
  path: string;
  key: string | null;
  org: string | null;
  headers: Record<string, string>;
  body: unknown;
  state: "in-flight" | "finished" | "failed";
};

function pathOf(request: Request) {
  const url = new URL(request.url());
  return url.origin === smokeOrigin && request.method() === "POST" ? url.pathname : "";
}

function observe(request: Request): ObservedWrite {
  const headers = request.headers();
  return {
    path: pathOf(request),
    key: headers["idempotency-key"] ?? null,
    org: headers["x-carnival-organization"] ?? null,
    headers,
    body: request.postDataJSON(),
    state: "in-flight",
  };
}

/** BrowserContext scope includes all tabs. It captures real attempts rather than UI text or reconstructed jobs. */
export function watchSmokeWrites(context: BrowserContext, paths: readonly string[]) {
  const order: ObservedWrite[] = [];
  const requests = new Map<Request, ObservedWrite>();
  const started = (request: Request) => {
    if (!paths.includes(pathOf(request))) return;
    const entry = observe(request);
    requests.set(request, entry);
    order.push(entry);
  };
  const completed = (request: Request) => {
    const result = requests.get(request);
    if (result) result.state = "finished";
  };
  const failed = (request: Request) => {
    const result = requests.get(request);
    if (result) result.state = "failed";
  };
  context.on("request", started);
  context.on("requestfinished", completed);
  context.on("requestfailed", failed);
  return {
    order,
    stop() {
      context.off("request", started);
      context.off("requestfinished", completed);
      context.off("requestfailed", failed);
    },
  };
}

function loopbackPath(path: string) {
  assert.match(path, /^\/api\/[a-z-]+\/[a-z-]+$/);
  return `${smokeOrigin}${path}`;
}

/**
 * Put a deliberate network failure *after* one real production response.
 * The browser sees a failed fetch but PostgreSQL and the response status can
 * prove that the original operation committed. No response is fabricated.
 */
export async function dropOneSmokeResponse(context: BrowserContext, path: string) {
  const result = Promise.withResolvers<{ intent: ObservedWrite; status: number; data: unknown }>();
  // The caller may wait for the browser's warning before checking this.
  void result.promise.catch(() => {});
  const routeFilter = loopbackPath(path);
  const handler = async (route: Route) => {
    try {
      const actual = await route.fetch({ maxRetries: 0 });
      result.resolve({ intent: observe(route.request()), status: actual.status(), data: await actual.json() });
    } catch (error) {
      result.reject(error);
    } finally {
      await route.abort("failed");
    }
  };
  await context.route(routeFilter, handler, { times: 1 });
  return { result: result.promise, remove: () => context.unroute(routeFilter, handler) };
}

/** Block transport only; once permitted, the original request is forwarded unchanged. */
export async function interceptSmokeWrites(
  context: BrowserContext,
  path: string,
  handle: (request: ObservedWrite, route: Route) => Promise<void>,
) {
  const filter = loopbackPath(path);
  const handler = (route: Route) => handle(observe(route.request()), route);
  await context.route(filter, handler);
  return () => context.unroute(filter, handler);
}

export function waitForWrite(trace: ObservedWrite[], predicate: (w: ObservedWrite) => boolean, label: string) {
  return waitFor(async () => trace.find(predicate) ?? null, label, 15_000);
}

/** Expires exactly one identified fixture session, without invalidating other operators. */
export async function expireSmokeSession(db: SQL, sessionId: string, userId: string) {
  const [where] = await db`SELECT current_database() AS db, current_user AS role`;
  assert.deepEqual({ ...where }, { db: "carnival_verify_smoke", role: "carnival_test" });
  const sessions = await db`
    UPDATE neon_auth.session SET "expiresAt"=clock_timestamp()-interval '1 minute'
    WHERE id=${sessionId}::uuid AND "userId"=${userId}::uuid RETURNING id
  `;
  assert.equal(sessions.length, 1, "did not expire exactly the identified offline fixture session");
}
