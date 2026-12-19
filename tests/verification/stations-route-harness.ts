import { configureVerificationProcess, stationsOrigin } from "./isolated";
import { assertPortFree } from "./runner";

/** Preliminary real exported-handler HTTP, intentionally not a Next/browser gate. */
export async function withStationHandlers(test: () => Promise<void>) {
  await assertPortFree(stationsOrigin);
  configureVerificationProcess("stations");
  const [auth, db, boothOptions, boothTickets, checkIns, complete, issueClaim, deskOptions, claims, payouts,
    kitchenOrders, transitions, sales, voids, report] = await Promise.all([
    import("../../src/app/api/auth/[...all]/route"),
    import("../../src/server/db"),
    import("../../src/app/api/booth/options/route"),
    import("../../src/app/api/booth/tickets/route"),
    import("../../src/app/api/booth/check-ins/route"),
    import("../../src/app/api/booth/complete/route"),
    import("../../src/app/api/booth/claims/route"),
    import("../../src/app/api/prize-desk/options/route"),
    import("../../src/app/api/prize-desk/claims/route"),
    import("../../src/app/api/prize-desk/payouts/route"),
    import("../../src/app/api/kitchen/orders/route"),
    import("../../src/app/api/kitchen/transitions/route"),
    import("../../src/app/api/seller/sales/route"),
    import("../../src/app/api/seller/voids/route"),
    import("../../src/app/api/admin/reconciliation/route"),
  ]);
  const handlers = new Map<string, (request: Request) => Promise<Response>>([
    ["GET /api/booth/options", boothOptions.GET], ["GET /api/booth/tickets", boothTickets.GET],
    ["POST /api/booth/check-ins", checkIns.POST], ["POST /api/booth/complete", complete.POST],
    ["POST /api/booth/claims", issueClaim.POST], ["GET /api/prize-desk/options", deskOptions.GET],
    ["GET /api/prize-desk/claims", claims.GET], ["POST /api/prize-desk/payouts", payouts.POST],
    ["GET /api/kitchen/orders", kitchenOrders.GET], ["POST /api/kitchen/transitions", transitions.POST],
    ["POST /api/seller/sales", sales.POST], ["POST /api/seller/voids", voids.POST],
    ["GET /api/admin/reconciliation", report.GET],
  ]);
  const { hostname, port } = new URL(stationsOrigin);
  const server = Bun.serve({ hostname, port: Number(port), fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/api/auth/") && request.method === "GET") return auth.GET(request);
    if (path.startsWith("/api/auth/") && request.method === "POST") return auth.POST(request);
    return handlers.get(`${request.method} ${path}`)?.(request) ?? new Response(null, { status: 404 });
  } });
  try {
    await test();
  } finally {
    await server.stop(true);
    await db.getPool().end();
  }
}
