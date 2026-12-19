import { operationErrorResponse, operationJson } from "@/server/operation-error";
import { sellerOptions } from "@/server/seller-read";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    return operationJson({ data: await sellerOptions(request.headers) });
  } catch (error) {
    return operationErrorResponse(error);
  }
}
