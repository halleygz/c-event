import { readAudit, reportParams } from "@/server/admin-reports";
import { operationErrorResponse, operationJson } from "@/server/operation-error";

export async function GET(request: Request) {
  try {
    return operationJson({ data: await readAudit(request.headers, reportParams(new URL(request.url).searchParams)) });
  } catch (error) { return operationErrorResponse(error); }
}
