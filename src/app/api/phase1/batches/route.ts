import { seedTicketBatch } from "@/server/batches";
import { operationErrorResponse, operationJson } from "@/server/operation-error";
import { readOperationJson, requireSameOrigin } from "@/server/request-guards";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    requireSameOrigin(request);
    const result = await seedTicketBatch(request.headers, await readOperationJson(request));
    return operationJson(result, result.replayed ? 200 : 201);
  } catch (error) {
    return operationErrorResponse(error);
  }
}
