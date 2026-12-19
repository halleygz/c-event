/** Phase 3 Seller wire types. Safe to import from client code. */
export type SellerBooth = {
  id: string;
  name: string;
  priceCents: number | null;
  type: "game" | "lucky_wheel" | "food" | "photo" | "other";
};

export type SellerCatalogItem = {
  id: string;
  boothId: string;
  name: string;
  category: "food" | "drink" | "game_entry";
  priceCents: number;
};

export type SellerBatch = {
  id: string;
  prefix: string;
  startSerial: number;
  endSerial: number;
  description: string | null;
  availableCount: number;
};

export type SellerOptions = {
  orgId: string;
  batches: SellerBatch[];
  booths: SellerBooth[];
  catalogItems: SellerCatalogItem[];
};

export type SellerTicketStatus = "available" | "sold" | "in_use" | "redeemed" | "voided";
export type SellerSearchBy = "code" | "buyer";

type TicketIdentity = { ticketId: string; batchId: string; code: string; serialNumber: number };

export type SellerTicket = TicketIdentity & {
  status: SellerTicketStatus;
  buyerName: string | null;
  boothId: string | null;
  boothName: string | null;
  catalogItemId: string | null;
  catalogItemName: string | null;
  isPrizeTicket: boolean;
  cashAmountCents: number | null;
  soldAt: string | null;
  redeemedAt: string | null;
  voidedAt: string | null;
  voidReason: string | null;
  refundAmountCents: number;
  kitchenOrderId: string | null;
};

export type SellerTickets = {
  orgId: string;
  tickets: SellerTicket[];
  hasMore: boolean;
};

export type SellerSaleInput = (
  | { mode: "exact"; code: string }
  | { mode: "next"; batchId: string }
) & {
  buyerName: string;
  boothId: string;
  catalogItemId?: string;
  cashAmountCents?: number;
  items?: { catalogItemId: string; quantity: number }[];
};

export type SellerSaleReceipt = TicketIdentity & {
  status: "sold";
  buyerName: string;
  boothId: string;
  boothName: string;
  catalogItemId: string | null;
  catalogItemName: string | null;
  cashAmountCents: number;
  soldAt: string;
  soldByName: string;
  kitchenOrderId: string | null;
  items?: { catalogItemId: string; name: string; quantity: number; unitPriceCents: number }[];
};

export type SellerVoidInput = { code: string; reason: string; refundAmountCents?: number };

export type SellerVoidReceipt = {
  ticketId: string;
  code: string;
  status: "voided";
  previousStatus: Exclude<SellerTicketStatus, "voided">;
  reason: string;
  cashAmountCents: number | null;
  refundAmountCents: number;
  voidedAt: string;
  voidedByName: string;
  cancelledKitchenOrderId: string | null;
  /** Additive Phase 4 fields; absent on receipts originally created in Phase 3. */
  cancelledClaimIds?: string[];
  cancelledKitchenOrderIds?: string[];
  voidedBonusCodes?: string[];
};

export type SellerReadResponse<T> = { data: T };
export type SellerMutationResponse<T> = { data: T; replayed: boolean };
