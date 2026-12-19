import { roles, withAuthorizedTransaction } from "@/server/authorization";
import { operationErrorResponse, operationJson } from "@/server/operation-error";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const data = await withAuthorizedTransaction(request.headers, roles, async (_tx, { orgId, userId }) => ({ orgId, userId }));
    return operationJson({ data });
  } catch (error) {
    return operationErrorResponse(error);
  }
}
