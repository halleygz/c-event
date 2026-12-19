import { readReconciliation, reportParams } from "@/server/admin-reports";
import { operationErrorResponse, operationJson } from "@/server/operation-error";

export async function GET(request: Request) {
  try {
    return operationJson({ data: await readReconciliation(request.headers, reportParams(new URL(request.url).searchParams)) });
  } catch (error) { return operationErrorResponse(error); }
}
