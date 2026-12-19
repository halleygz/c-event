import { assertPortFree } from "./runner";
import { configureVerificationProcess, sellerOrigin } from "./isolated";

/**
 * Preliminary checks while another agent owns .next. This dispatches to the
 * actual exported App Router functions over loopback, but does not test Next
 * routing, bundling, SSR, client behavior, or the production server.
 */
export async function withSellerRouteHandlers(test: () => Promise<void>) {
  await assertPortFree(sellerOrigin);
  configureVerificationProcess("seller");
  const [auth, options, tickets, sales, voids, adminCatalog, kitchenOrders, kitchenTransitions, reconciliation, db] = await Promise.all([
    import("../../src/app/api/auth/[...all]/route"),
    import("../../src/app/api/seller/options/route"),
    import("../../src/app/api/seller/tickets/route"),
    import("../../src/app/api/seller/sales/route"),
    import("../../src/app/api/seller/voids/route"),
    import("../../src/app/api/admin/[resource]/[[...target]]/route"),
    import("../../src/app/api/kitchen/orders/route"),
    import("../../src/app/api/kitchen/transitions/route"),
    import("../../src/app/api/admin/reconciliation/route"),
    import("../../src/server/db"),
  ]);
  const handlers = new Map<string, (request: Request) => Promise<Response>>([
    ["GET /api/seller/options", options.GET],
    ["GET /api/seller/tickets", tickets.GET],
    ["POST /api/seller/sales", sales.POST],
    ["POST /api/seller/voids", voids.POST],
    ["GET /api/admin/reconciliation", reconciliation.GET],
    ["GET /api/kitchen/orders", kitchenOrders.GET],
    ["POST /api/kitchen/transitions", kitchenTransitions.POST],
  ]);
  const { hostname, port } = new URL(sellerOrigin);
  const server = Bun.serve({
    hostname, port: Number(port),
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/api/auth/") && request.method === "GET") return auth.GET(request);
      if (path.startsWith("/api/auth/") && request.method === "POST") return auth.POST(request);
      const match = /^\/api\/admin\/catalog\/([0-9a-f-]+)$/.exec(path);
      if (request.method === "PATCH" && match) {
        return adminCatalog.PATCH(request, { params: Promise.resolve({ resource: "catalog", target: [match[1]] }) });
      }
      return handlers.get(`${request.method} ${path}`)?.(request) ?? new Response(null, { status: 404 });
    },
  });
  try {
    await test();
  } finally {
    await server.stop(true);
    await db.getPool().end();
  }
}
