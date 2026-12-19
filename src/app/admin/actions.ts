"use server";

import { headers } from "next/headers";
import { z } from "zod";
import { adminResource, dispatchAdminChange } from "@/server/admin";
import { authEnvironment } from "@/server/auth";
import { OperationError, operationErrorResponse } from "@/server/operation-error";

const formContext = z.strictObject({
  resource: adminResource, target: z.array(z.string()).max(2), orgId: z.uuid(), key: z.string().max(128),
});

export async function runAdminAction(context: unknown, input: unknown): Promise<{
  ok: boolean; message: string; retryable?: boolean;
}> {
  try {
    const { resource, target, orgId, key } = formContext.parse(context);
    const requestHeaders = new Headers(await headers());
    if (requestHeaders.get("Origin") !== authEnvironment().baseURL) {
      throw new OperationError(403, "INVALID_ORIGIN", "Submit this form from the Carnival application origin.");
    }
    requestHeaders.set("Idempotency-Key", key);
    requestHeaders.set("X-Carnival-Organization", orgId);
    if (resource === "staff" && typeof input === "object" && input && "mode" in input && input.mode === "provision") {
      throw new OperationError(400, "INVALID_INPUT", "Use the protected account provisioning API for new credentials.");
    }
    await dispatchAdminChange(requestHeaders, resource, target, input);
    return { ok: true, message: target[1] === "retire" ? "Unsold tickets retired." : target.length ? "Changes saved." : "Created successfully." };
  } catch (error) {
    const response = operationErrorResponse(error);
    const { error: body } = await response.json();
    return { ok: false, message: body.message, retryable: response.status >= 500 };
  }
}
