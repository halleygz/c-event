import "server-only";
import { z } from "zod";
import { adminBatches, adminBooths, adminCatalog, adminResources, inventoryChanges,
  retireBatch, type AdminResource } from "./admin-inventory";
import { adminStaff, changeStaff } from "./admin-staff";
import { OperationError } from "./operation-error";

export const adminReads = { booths: adminBooths, catalog: adminCatalog, staff: adminStaff, batches: adminBatches, "prize-ranges": adminBooths };
export const adminResource = z.enum(adminResources);

export function dispatchAdminChange(headers: Headers, resource: AdminResource, target: string[], body: unknown) {
  const id = target.length > 0 ? z.uuid().parse(target[0]) : null;
  if (resource === "batches" && id && target.length === 2 && target[1] === "retire") {
    return retireBatch(headers, id, body);
  }
  if (target.length > 1) throw new OperationError(404, "NOT_FOUND", "Endpoint not found.");
  return (resource === "staff" ? changeStaff : inventoryChanges[resource])(headers, id, body);
}
