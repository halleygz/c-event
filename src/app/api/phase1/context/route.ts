import { requireBoothAccess, roles, withAuthorizedTransaction } from "@/server/authorization";
import { operationErrorResponse, operationJson } from "@/server/operation-error";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const requestedBooth = new URL(request.url).searchParams.get("boothId");
  try {
    const data = await withAuthorizedTransaction(request.headers, roles, async (tx, actor) => {
      if (requestedBooth !== null) await requireBoothAccess(tx, actor, requestedBooth);
      return actor;
    });
    return operationJson({ data });
  } catch (error) {
    return operationErrorResponse(error);
  }
}
