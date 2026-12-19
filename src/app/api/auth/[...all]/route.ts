import { z } from "zod";
import { getAuth } from "@/server/auth";
import { operationErrorResponse, operationJson } from "@/server/operation-error";
import { readOperationJson, requireSameOrigin } from "@/server/request-guards";

export const runtime = "nodejs";

// Deny by default including signup, invitations, organization creation, membership
// mutations, and account deletion. App-owned admin flows must authorize explicitly.
const publicPaths = new Set([
  "GET /api/auth/get-session",
  "GET /api/auth/organization/list",
  "POST /api/auth/sign-in/email",
  "POST /api/auth/sign-out",
  "POST /api/auth/organization/set-active",
]);
const activeOrganizationInput = z.strictObject({ organizationId: z.uuid().nullable() });

async function handler(request: Request) {
  const path = new URL(request.url).pathname;
  if (!publicPaths.has(`${request.method} ${path}`)) {
    return operationJson({ error: { code: "NOT_FOUND", message: "Endpoint not found." } }, 404);
  }
  try {
    if (request.method === "POST") requireSameOrigin(request);
    if (path === "/api/auth/organization/set-active") {
      activeOrganizationInput.parse(await readOperationJson(request.clone()));
    }
    const response = await getAuth().handler(request);
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    return operationErrorResponse(error);
  }
}

export const GET = handler;
export const POST = handler;
