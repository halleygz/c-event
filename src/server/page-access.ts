import "server-only";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { permissions, roles, withAuthorizedTransaction } from "./authorization";
import { OperationError } from "./operation-error";

export async function pageRequestHeaders() {
  return new Headers(await headers());
}

export function handlePageAccess(error: unknown, admin: boolean): never {
  if (error instanceof OperationError) {
    if (error.status === 401) redirect("/sign-in");
    if (error.code === "NO_ACTIVE_ORGANIZATION") redirect("/organizations");
    if (error.status === 403) redirect(admin ? "/operator" : "/organizations?access=unavailable");
  }
  throw error;
}

export async function workspace(admin: boolean) {
  try {
    return await withAuthorizedTransaction(await pageRequestHeaders(), admin ? permissions.administer : roles, async (tx, actor) => {
      const { rows: [org] } = await tx.query<{ name: string }>("SELECT name FROM neon_auth.organization WHERE id = $1", [actor.orgId]);
      return { ...actor, orgName: org.name };
    });
  } catch (error) { handlePageAccess(error, admin); }
}

export async function adminPage<T>(read: (headers: Headers) => Promise<T>) {
  try {
    return await read(await pageRequestHeaders());
  } catch (error) { handlePageAccess(error, true); }
}
