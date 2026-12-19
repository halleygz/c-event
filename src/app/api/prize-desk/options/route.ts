import { prizeDeskOptions } from "@/server/station-prize";
import { stationGet } from "@/server/station-common";

export const runtime = "nodejs";
export const GET = stationGet(prizeDeskOptions);
