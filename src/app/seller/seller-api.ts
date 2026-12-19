import type {
  SellerReadResponse,
  SellerSaleInput,
  SellerSaleReceipt,
  SellerVoidInput,
  SellerVoidReceipt,
} from "@/lib/seller-contract";

export type SellerIntent =
  | { kind: "sale"; body: SellerSaleInput }
  | { kind: "void"; body: SellerVoidInput };

type ErrorDetails = Record<string, unknown>;

export class SellerRequestError extends Error {
  constructor(readonly code: string, message: string, readonly uncertain = false, readonly details?: ErrorDetails) {
    super(message);
  }
}

const orgHeader = "X-Carnival-Organization";
const timeoutMs = 15_000;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unreadable() {
  return new SellerRequestError("UNCONFIRMED", "The server response could not be verified.", true);
}

async function responseBody(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (!object(body)) throw unreadable();
  if (response.ok) return body;
  const error = body.error;
  if (!object(error) || typeof error.code !== "string" || typeof error.message !== "string") throw unreadable();
  throw new SellerRequestError(
    error.code, error.message, response.status >= 500 || response.status === 429,
    object(error.details) ? error.details : undefined,
  );
}

export async function getSellerData<T extends { orgId: string }>(
  path: string, orgId: string, cancel: AbortSignal,
): Promise<T> {
  const response = await fetch(`/api/seller/${path}`, {
    headers: { [orgHeader]: orgId },
    cache: "no-store",
    signal: AbortSignal.any([cancel, AbortSignal.timeout(timeoutMs)]),
  });
  const body = await responseBody(response) as Partial<SellerReadResponse<T>>;
  if (!object(body.data) || body.data.orgId !== orgId) {
    throw new SellerRequestError("ACTIVE_ORGANIZATION_CHANGED", "Reopen the seller station for the active event.");
  }
  return body.data as T;
}

export function verifySellerReceipt(data: unknown, intent: SellerIntent): data is SellerSaleReceipt | SellerVoidReceipt {
  if (!object(data) || typeof data.ticketId !== "string" || typeof data.code !== "string" || !data.code.trim()) return false;

  if (intent.kind === "sale") {
    return data.status === "sold" && data.boothId === intent.body.boothId
      && (intent.body.mode === "exact" ? data.code === intent.body.code : data.batchId === intent.body.batchId)
      && Number.isSafeInteger(data.cashAmountCents);
  }
  return data.status === "voided" && data.code === intent.body.code && Number.isSafeInteger(data.refundAmountCents);
}
