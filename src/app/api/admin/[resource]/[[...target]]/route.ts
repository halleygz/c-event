import { adminReads, adminResource, dispatchAdminChange } from "@/server/admin";
import { OperationError, operationErrorResponse, operationJson } from "@/server/operation-error";
import { readOperationJson, requireSameOrigin } from "@/server/request-guards";

type Params = { params: Promise<{ resource: string; target?: string[] }> };
export const runtime = "nodejs";

function notFound(): never {
  throw new OperationError(404, "NOT_FOUND", "Endpoint not found.");
}

async function targetFor(context: Params) {
  const { resource, target = [] } = await context.params;
  const parsed = adminResource.safeParse(resource);
  if (!parsed.success) notFound();
  return { resource: parsed.data, target };
}

export async function GET(request: Request, context: Params) {
  try {
    const { resource, target } = await targetFor(context);
    if (target.length) notFound();
    return operationJson({ data: await adminReads[resource](request.headers) });
  } catch (error) { return operationErrorResponse(error); }
}

async function mutate(request: Request, context: Params) {
  try {
    requireSameOrigin(request);
    const { resource, target } = await targetFor(context);
    const create = request.method === "POST" && target.length === 0;
    const edit = request.method === "PATCH" && target.length === 1;
    const retire = request.method === "POST" && resource === "batches" && target.length === 2 && target[1] === "retire";
    if (!create && !edit && !retire) notFound();
    const result = await dispatchAdminChange(request.headers, resource, target, await readOperationJson(request));
    return operationJson(result, create && !result.replayed ? 201 : 200);
  } catch (error) { return operationErrorResponse(error); }
}

export const POST = mutate;
export const PATCH = mutate;
