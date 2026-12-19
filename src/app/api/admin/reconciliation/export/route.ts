import { reconciliationCsv, reconciliationPdf } from "@/server/admin-exports";
import { readReconciliation, reportParams } from "@/server/admin-reports";
import { OperationError, operationErrorResponse } from "@/server/operation-error";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const format = params.get("format");
    if (format !== "csv" && format !== "pdf") {
      throw new OperationError(400, "INVALID_FORMAT", "Choose csv or pdf.");
    }
    const salesOnly = params.get("view") === "sales";
    const report = await readReconciliation(request.headers, reportParams(params), true, salesOnly);
    const expectedOrg = params.get("org");
    if (expectedOrg !== null && expectedOrg !== report.orgId) {
      throw new OperationError(409, "ACTIVE_ORGANIZATION_CHANGED", "Select the organization this export was prepared for.");
    }
    return new Response(format === "csv" ? reconciliationCsv(report) : Uint8Array.from(await reconciliationPdf(report)), {
      headers: {
        "Content-Type": format === "csv" ? "text/csv; charset=utf-8" : "application/pdf",
        "Content-Disposition": `attachment; filename="carnival-${salesOnly ? "sales" : "reconciliation"}.${format}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) { return operationErrorResponse(error); }
}
