import { prizeDeskPayout } from "@/server/station-prize";
import { stationPost } from "@/server/station-common";

export const runtime = "nodejs";
export const POST = stationPost(prizeDeskPayout);
