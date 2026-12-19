import type { SellerBatch, SellerBooth, SellerTicketStatus } from "./seller-contract";

export type StationSearchBy = "code" | "buyer";
export type StationReadResponse<T> = { data: T };
export type StationMutationResponse<T> = { data: T; replayed: boolean };
export type StationAction = { actorName: string; at: string };
export type ClaimStatus = "pending" | "redeemed" | "cancelled";
export type KitchenStatus = "queued" | "preparing" | "ready" | "delivered" | "cancelled";

export type BoothStation = SellerBooth & { hasPrizes: boolean };
export type BoothRewardItem = {
  id: string; name: string; boothId: string; boothName: string; category: "prize" | "food" | "drink";
};
export type BoothOptions = {
  orgId: string; boothId: string | null; booths: BoothStation[];
  catalogItems: BoothRewardItem[]; bonusBooths: SellerBooth[];
};
export type BoothTicket = {
  ticketId: string; code: string; status: SellerTicketStatus; boothId: string | null; boothName: string | null;
  buyerName: string | null; isPrizeTicket: boolean; claimId: string | null; claimStatus: ClaimStatus | null;
  lastAction: StationAction | null;
};
export type BoothTickets = { orgId: string; boothId: string; tickets: BoothTicket[]; hasMore: boolean };
export type BoothTicketInput = { boothId: string; code: string };
export type BoothClaimInput = BoothTicketInput & {
  reward: { kind: "catalog"; catalogItemId: string } | { kind: "bonus"; boothId: string };
};
export type BoothTicketReceipt = StationAction & {
  ticketId: string; code: string; boothId: string; status: "in_use" | "redeemed";
};
export type BoothClaimReceipt = StationAction & {
  ticketId: string; code: string; boothId: string; status: "redeemed"; claimId: string; claimStatus: "pending";
  rewardKind: "physical" | "food" | "bonus"; kitchenOrderId: string | null;
};

export type PrizeDeskOptions = { orgId: string; boothId: string | null; batches: SellerBatch[] };
export type PrizeReward =
  | { kind: "physical"; catalogItemId: string; name: string }
  | { kind: "food"; catalogItemId: string; name: string; boothId: string; boothName: string;
      kitchenOrderId: string; kitchenStatus: KitchenStatus }
  | { kind: "bonus"; boothId: string; boothName: string; bonusTicketId: string | null; bonusCode: string | null };
export type PrizeClaim = {
  claimId: string; ticketId: string; code: string; ticketStatus: SellerTicketStatus; buyerName: string;
  boothId: string; boothName: string; status: ClaimStatus; reward: PrizeReward;
  issued: StationAction; lastAction: StationAction;
};
export type PrizeClaims = { orgId: string; claims: PrizeClaim[]; hasMore: boolean };
export type PrizePayoutInput = { code: string; batchId?: string };
export type PrizePayoutReceipt = StationAction & {
  claimId: string; ticketId: string; code: string; status: "redeemed";
  rewardKind: "physical" | "food" | "bonus"; bonusCode: string | null; bonusTicketId: string | null;
  kitchenOrderId: string | null;
};

export type KitchenOrder = {
  orderId: string; ticketId: string; code: string; boothId: string; boothName: string;
  buyerName: string; catalogItemId: string; itemName: string; quantity: number; status: KitchenStatus;
  kind: "direct" | "voucher"; claimStatus: ClaimStatus | null; handoffAuthorized: boolean;
  createdAt: string; completedAt: string | null; lastAction: StationAction | null;
};
export type KitchenOrders = { orgId: string; boothId: string | null; orders: KitchenOrder[]; hasMore: boolean };
export type KitchenTransitionInput = { orderId: string; expectedStatus: KitchenStatus; nextStatus: KitchenStatus };
export type KitchenTransitionReceipt = StationAction & {
  orderId: string; ticketId: string; code: string; previousStatus: KitchenStatus; status: KitchenStatus;
};
