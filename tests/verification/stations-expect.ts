import assert from "node:assert/strict";
import { type SQL } from "bun";
import { stationBoothDefs, type StationsFixture } from "./stations-fixture";
import { stationGraph } from "./stations-http";

export function boothLabel(f: StationsFixture, booth: keyof typeof stationBoothDefs) {
  return { boothId: f.booths[booth], boothName: stationBoothDefs[booth].name };
}

export function publicStationFields(value: unknown, ...hidden: string[]) {
  const text = JSON.stringify(value);
  assert.doesNotMatch(text, /"(?:cashAmountCents|refundAmountCents|priceCents|soldByName|receipt)"\s*:/);
  for (const name of hidden) assert.ok(!text.includes(name), "station response leaked an out-of-scope buyer");
}

export async function peekStation(db: SQL, org: string, code: string, type: "orders" | "claims" | "children") {
  const graph = await stationGraph(db, org, code);
  assert.equal(graph[type].length, 1, `${code} is expected to have exactly one ${type} row`);
  return graph[type][0] as { id: string; status: string };
}
