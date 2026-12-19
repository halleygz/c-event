import { expect, test } from "bun:test";
import { conflictEntry, confirmedEnvelope, prepare, queueKey, type SyncPath } from "./sync-queue";

test("intents have distinct keys and immutable serialized bodies", () => {
  const input = { code: "GAME-0012", boothId: "booth-a" };
  const first = prepare("booth/check-ins", input);
  const second = prepare("booth/check-ins", input);
  input.code = "GAME-0013";
  expect(first.key).not.toBe(second.key);
  expect(first.body).toBe('{"code":"GAME-0012","boothId":"booth-a"}');
  expect(first.summary).toBe("Check in ticket GAME-0012");
  expect(() => prepare("admin/staff" as SyncPath, input)).toThrow();
});

test("operator and event are independent storage boundaries", () => {
  const first = queueKey({ userId: "operator-1", orgId: "event-1" });
  expect(queueKey({ userId: "operator-2", orgId: "event-1" })).not.toBe(first);
  expect(queueKey({ userId: "operator-1", orgId: "event-2" })).not.toBe(first);
});

test("a conflict keeps the request identity and server cause, not the buyer payload", () => {
  const intent = prepare("seller/sales", { mode: "exact", code: "GAME-0012", buyerName: "Private Buyer", boothId: "booth-a" });
  const cause = { status: 409, code: "TICKET_NOT_AVAILABLE", message: "Ticket no longer available.", details: { status: "sold" } };
  const result = conflictEntry(intent, cause);
  expect(result).toEqual({ state: "conflict", key: intent.key, at: intent.at, path: intent.path, summary: "Sell ticket GAME-0012", cause });
  expect(JSON.stringify(result)).not.toContain("Private Buyer");
});

test("a receipt must match the persisted target and transition before deletion", () => {
  const intent = prepare("kitchen/transitions", { orderId: "order-1", expectedStatus: "ready", nextStatus: "delivered" }, "FOOD-0020");
  const data = { code: "FOOD-0020", orderId: "order-1", ticketId: "ticket-1", previousStatus: "ready", status: "delivered", actorName: "Operator", at: "today" };
  expect(confirmedEnvelope({ data, replayed: true }, intent)).toBe(true);
  expect(confirmedEnvelope({ data }, intent)).toBe(false);
  expect(confirmedEnvelope({ data: { ...data, orderId: "order-2" }, replayed: false }, intent)).toBe(false);
  expect(confirmedEnvelope({ data: { ...data, status: "cancelled" }, replayed: false }, intent)).toBe(false);
});
