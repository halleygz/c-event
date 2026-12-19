import { operationErrorResponse, operationJson } from "@/server/operation-error";
import { sellerTickets } from "@/server/seller-read";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    return operationJson({ data: await sellerTickets(request.headers, new URL(request.url).searchParams) });
  } catch (error) {
    return operationErrorResponse(error);
  }
}
