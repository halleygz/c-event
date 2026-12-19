import { operationErrorResponse, operationJson } from "@/server/operation-error";
import { readOperationJson, requireSameOrigin } from "@/server/request-guards";
import { voidSellerTicket } from "@/server/seller";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    return operationJson(await voidSellerTicket(request.headers, await readOperationJson(request)));
  } catch (error) {
    return operationErrorResponse(error);
  }
}
