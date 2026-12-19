import { operationErrorResponse, operationJson } from "@/server/operation-error";
import { readOperationJson, requireSameOrigin } from "@/server/request-guards";
import { sellTicket } from "@/server/seller";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    const result = await sellTicket(request.headers, await readOperationJson(request));
    return operationJson(result, result.replayed ? 200 : 201);
  } catch (error) {
    return operationErrorResponse(error);
  }
}
