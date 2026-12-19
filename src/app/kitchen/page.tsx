import type { Metadata } from "next";
import { StationFrame } from "@/components/station/frame";
import { KitchenScreen } from "./screen";

export const metadata: Metadata = { title: "Kitchen Board | Carnival Operations" };
export default function KitchenPage() {
  return <StationFrame role="kitchen" title="Kitchen board" description="Prepare orders and confirm delivery before handing over food.">
    {(actor) => <KitchenScreen key={`${actor.orgId}:${actor.userId}`} orgId={actor.orgId} />}
  </StationFrame>;
}
