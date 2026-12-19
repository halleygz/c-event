import "server-only";
import { authEnvironment } from "./auth";
import { OperationError } from "./operation-error";

export function requireSameOrigin(request: Request): void {
  if (request.headers.get("Origin") !== authEnvironment().baseURL) {
    throw new OperationError(403, "INVALID_ORIGIN", "This request must come from the Carnival application origin.");
  }
}

export async function readOperationJson(request: Request): Promise<unknown> {
  if (request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new OperationError(400, "INVALID_INPUT", "Send a JSON request body.");
  }
  const reader = request.body?.getReader();
  const decoder = new TextDecoder();
  const maxBytes = 16_384;
  let text = "";
  let length = 0;
  while (reader) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel();
      throw new OperationError(400, "INVALID_INPUT", "The request body exceeds the allowed size.");
    }
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}
