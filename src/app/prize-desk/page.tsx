import type { Metadata } from "next";
import { StationFrame } from "@/components/station/frame";
import { PrizeDeskScreen } from "./screen";

export const metadata: Metadata = { title: "Prize Desk | Carnival Operations" };
export default function PrizeDeskPage() {
  return <StationFrame role="prize_desk" title="Prize desk" description="Verify the claim and confirm payout before handing over a prize.">
    {(actor) => <PrizeDeskScreen key={`${actor.orgId}:${actor.userId}`} orgId={actor.orgId} />}
  </StationFrame>;
}
