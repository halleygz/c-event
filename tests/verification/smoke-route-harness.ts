import { configureVerificationProcess, smokeOrigin } from "./isolated";
import { assertPortFree } from "./runner";

/** Real exported-handler preflight only; no Next build, routing, rendering, or browser. */
export async function withSmokeRouteHandlers(run: () => Promise<void>) {
  await assertPortFree(smokeOrigin);
  configureVerificationProcess("smoke");
  const [auth, admin, seller, voids, checkIn, claims, payout, kitchen, report, audit, exported, db] = await Promise.all([
    import("../../src/app/api/auth/[...all]/route"),
    import("../../src/app/api/admin/[resource]/[[...target]]/route"),
    import("../../src/app/api/seller/sales/route"),
    import("../../src/app/api/seller/voids/route"),
    import("../../src/app/api/booth/check-ins/route"),
    import("../../src/app/api/booth/claims/route"),
    import("../../src/app/api/prize-desk/payouts/route"),
    import("../../src/app/api/kitchen/transitions/route"),
    import("../../src/app/api/admin/reconciliation/route"),
    import("../../src/app/api/admin/audit/route"),
    import("../../src/app/api/admin/reconciliation/export/route"),
    import("../../src/server/db"),
  ]);
  const exact = new Map<string, (request: Request) => Promise<Response>>([
    ["POST /api/seller/sales", seller.POST], ["POST /api/seller/voids", voids.POST],
    ["POST /api/booth/check-ins", checkIn.POST], ["POST /api/booth/claims", claims.POST],
    ["POST /api/prize-desk/payouts", payout.POST], ["POST /api/kitchen/transitions", kitchen.POST],
    ["GET /api/admin/reconciliation", report.GET], ["GET /api/admin/audit", audit.GET],
    ["GET /api/admin/reconciliation/export", exported.GET],
  ]);
  const { hostname, port } = new URL(smokeOrigin);
  const server = Bun.serve({ hostname, port: Number(port), fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/api/auth/") && request.method === "GET") return auth.GET(request);
    if (path.startsWith("/api/auth/") && request.method === "POST") return auth.POST(request);
    const selected = exact.get(`${request.method} ${path}`);
    if (selected) return selected(request);
    const match = /^\/api\/admin\/(booths|catalog|staff|batches)$/.exec(path);
    if (match && request.method === "POST") {
      return admin.POST(request, { params: Promise.resolve({ resource: match[1] }) });
    }
    return new Response(null, { status: 404 });
  } });
  try {
    await run();
  } finally {
    await server.stop(true);
    await db.getPool().end();
  }
}
