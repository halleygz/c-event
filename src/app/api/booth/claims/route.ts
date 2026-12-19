import { boothIssueClaim } from "@/server/station-booth";
import { stationPost } from "@/server/station-common";

export const runtime = "nodejs";
export const POST = stationPost(boothIssueClaim, 201);
