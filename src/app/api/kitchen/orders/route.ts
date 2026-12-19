import { kitchenOrders } from "@/server/station-kitchen";
import { stationGet } from "@/server/station-common";

export const runtime = "nodejs";
export const GET = stationGet(kitchenOrders);
