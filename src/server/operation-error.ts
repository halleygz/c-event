import { ZodError } from "zod";
import { sqlState } from "./db";

export type ErrorDetails = Record<string, string | number | boolean | null>;
export type OperationStatus = 400 | 401 | 403 | 404 | 409 | 503;

export class OperationError extends Error {
  constructor(
    readonly status: OperationStatus,
    readonly code: string,
    message: string,
    readonly details?: ErrorDetails,
  ) {
    super(message);
    this.name = "OperationError";
  }
}

export function conflict(code: string, message: string, details?: ErrorDetails) {
  return new OperationError(409, code, message, details);
}

export function operationJson(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/** The only fields that become public are developer-authored OperationError fields. */
export function operationErrorResponse(error: unknown) {
  if (error instanceof OperationError) {
    return operationJson({ error: { code: error.code, message: error.message, details: error.details } }, error.status);
  }
  if (error instanceof ZodError || error instanceof SyntaxError) {
    return operationJson({ error: { code: "INVALID_INPUT", message: "The request contains invalid input." } }, 400);
  }
  if (["40001", "40P01", "55P03", "57014", "ECONNRESET", "ECONNREFUSED"].includes(sqlState(error) ?? "")) {
    return operationJson({ error: { code: "RETRY_LATER", message: "Temporarily unavailable. Retry with the same idempotency key." } }, 503);
  }
  console.error("Unexpected operation error. Database error details are intentionally omitted.");
  return operationJson({ error: { code: "INTERNAL_ERROR", message: "The operation could not be completed." } }, 500);
}
