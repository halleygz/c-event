import { boothTickets } from "@/server/station-booth";
import { stationGet } from "@/server/station-common";

export const runtime = "nodejs";
export const GET = stationGet(boothTickets);
