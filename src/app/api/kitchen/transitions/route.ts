import { kitchenTransition } from "@/server/station-kitchen";
import { stationPost } from "@/server/station-common";

export const runtime = "nodejs";
export const POST = stationPost(kitchenTransition);
