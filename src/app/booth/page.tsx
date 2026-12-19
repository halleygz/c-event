import type { Metadata } from "next";
import { StationFrame } from "@/components/station/frame";
import { BoothScreen } from "./screen";

export const metadata: Metadata = { title: "Booth Check-In | Carnival Operations" };
export default function BoothPage() {
  return <StationFrame role="booth_staff" title="Booth check-in" description="Verify the printed ticket before accepting it.">
    {(actor) => <BoothScreen key={`${actor.orgId}:${actor.userId}`} orgId={actor.orgId} />}
  </StationFrame>;
}
