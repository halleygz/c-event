import assert from "node:assert/strict";
import { type SQL } from "bun";
import {
  appOrigin, connectVerificationDb, isVerificationOrigin, type VerificationTarget, verificationEnv, verificationOrigin,
} from "./isolated";

export async function command(
  scenario: VerificationTarget,
  args: string[],
  input?: string,
): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn(args, {
    env: { ...verificationEnv(scenario), CARNIVAL_TEST_DB_URL: verificationEnv(scenario).DB_URL },
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  return { code, output: `${stdout}${stderr}` };
}

export async function run(scenario: VerificationTarget, args: string[], input?: string): Promise<string> {
  const result = await command(scenario, args, input);
  assert.equal(result.code, 0, `${args.join(" ")} failed:\n${result.output}`);
  return result.output;
}

export async function reset(scenario: VerificationTarget): Promise<void> {
  const db = await connectVerificationDb(scenario);
  try {
    await db.begin(async (tx) => {
      await tx`DROP SCHEMA IF EXISTS carnival CASCADE`;
      await tx`DROP SCHEMA IF EXISTS neon_auth CASCADE`;
      await tx`DROP EXTENSION IF EXISTS btree_gist`;
    });
  } finally {
    await db.close();
  }
}

export async function assertEmpty(db: SQL): Promise<void> {
  const objects = await db`
    SELECT nspname AS name FROM pg_namespace
    WHERE nspname NOT IN ('public', 'information_schema') AND nspname NOT LIKE 'pg_%'
    UNION ALL
    SELECT relname FROM pg_class JOIN pg_namespace ON pg_namespace.oid = relnamespace
    WHERE nspname = 'public'
  `;
  assert.equal(objects.length, 0, "Assigned database is not empty; use the explicit --reset option");
}

export async function assertPortFree(origin = appOrigin): Promise<void> {
  if (!isVerificationOrigin(origin)) throw new Error("Verification is loopback-only");
  const { hostname, port } = new URL(origin);
  const marker = Bun.serve({
    hostname, port: Number(port), fetch: () => new Response(null, { status: 204 }),
  });
  await marker.stop(true);
}

export async function withNext<T>(scenario: VerificationTarget, test: () => Promise<T>): Promise<T> {
  const origin = verificationOrigin(scenario);
  const { hostname, port } = new URL(origin);
  await assertPortFree(origin);
  const proc = Bun.spawn(
    ["node", "./node_modules/next/dist/bin/next", "start", "--hostname", hostname, "--port", port],
    {
      env: { ...verificationEnv(scenario), NEXT_TELEMETRY_DISABLED: "1" },
      stdout: "inherit", stderr: "inherit",
    },
  );
  try {
    await waitFor(async () => {
      if (proc.exitCode !== null) throw new Error(`Next start exited (${proc.exitCode})`);
      let response: Response;
      try {
        response = await fetch(`${origin}/api/auth/get-session`, {
          signal: AbortSignal.timeout(1_000),
        });
      } catch {
        return null;
      }
      await response.body?.cancel();
      return response.ok ? true : null;
    }, "Next production handler ready", 15_000);
    return await test();
  } finally {
    if (proc.exitCode === null) proc.kill();
    await proc.exited;
  }
}

/** Waits for a real condition instead of relying on fixed race timing. */
export async function waitFor<T>(check: () => Promise<T | null>, label: string, ms: number): Promise<T> {
  const until = performance.now() + ms;
  do {
    const result = await check();
    if (result !== null) return result;
    await Bun.sleep(20);
  } while (performance.now() < until);
  throw new Error(`Timed out: ${label}`);
}

export async function expectSqlState(runQuery: () => PromiseLike<unknown>, expected: string | string[]) {
  await assert.rejects(async () => { await runQuery(); }, (error: unknown) => {
    assert.ok(error && typeof error === "object" && "errno" in error, "Expected a PostgreSQL SQLSTATE");
    assert.ok([expected].flat().includes(String(error.errno)), `Unexpected SQLSTATE ${error.errno}`);
    return true;
  });
}

export async function json<T>(response: Response, status: number, label: string): Promise<T> {
  // Do not include arbitrary response contents in assertion failures.
  assert.equal(response.status, status, `${label} (HTTP status)`);
  assert.match(response.headers.get("content-type") ?? "", /application\/json/i, label);
  return (await response.json()) as T;
}

export async function opError(response: Response, status: number, code: string) {
  const payload = await json<{ error: { code: string; details?: unknown } }>(response, status, code);
  assert.equal(payload.error.code, code);
  return payload.error;
}
