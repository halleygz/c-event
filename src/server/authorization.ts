import "server-only";
import { getAuth } from "./auth";
import { type Transaction, withTransaction } from "./db";
import { OperationError, conflict } from "./operation-error";

export const roles = ["admin", "seller", "booth_staff", "prize_desk", "kitchen"] as const;
export type OperationalRole = (typeof roles)[number];
export const permissions = {
  administer: ["admin"],
  sell: ["admin", "seller"],
  void: ["admin", "seller"],
  booth: ["admin", "booth_staff"],
  prize: ["admin", "prize_desk"],
  kitchen: ["admin", "kitchen"],
} as const satisfies Record<string, readonly OperationalRole[]>;

export type Actor = Readonly<{
  orgId: string;
  userId: string;
  role: OperationalRole;
  boothId: string | null;
  name: string;
}>;

export function toOperationalRole(role: string): OperationalRole | null {
  if (role === "owner") return "admin";
  return roles.find((candidate) => role === candidate) ?? null;
}

const uuidRE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

async function verifySession(headers: Headers) {
  const session = await getAuth().api.getSession({
    headers, query: { disableCookieCache: true, disableRefresh: true },
  });
  if (!session) throw new OperationError(401, "UNAUTHENTICATED", "Sign in to continue.");
  const organizationId = session.session.activeOrganizationId;
  if (!organizationId || !uuidRE.test(organizationId)) {
    throw new OperationError(403, "NO_ACTIVE_ORGANIZATION", "Select an organization before continuing.");
  }
  return { userId: session.user.id, sessionId: session.session.id, orgId: organizationId };
}

async function authorize(
  tx: Transaction,
  identity: Awaited<ReturnType<typeof verifySession>>,
  allowedRoles: readonly OperationalRole[],
): Promise<Actor> {
  const { orgId, userId, sessionId } = identity;
  const { rows } = await tx.query<{ name: string; role: string; booth_id: string | null; active: boolean }>(`
    SELECT u.name, m.role, p.booth_id, p.active
    FROM neon_auth.session s
    JOIN neon_auth."user" u ON u.id = s."userId"
    JOIN neon_auth.member m ON m."userId" = s."userId" AND m."organizationId" = $1
    JOIN carnival.staff_profiles p ON p.org_id = m."organizationId" AND p.user_id = m."userId"
    WHERE s.id = $2 AND s."userId" = $3 AND s."activeOrganizationId" = $1::uuid::text
      AND s."expiresAt" > now()
      -- Honor optional hosted-auth restrictions without enabling global admin APIs.
      AND NOT (coalesce((to_jsonb(u)->>'banned')::boolean, false)
        AND coalesce((to_jsonb(u)->>'banExpires')::timestamptz, 'infinity') > now())
      AND to_jsonb(s)->>'impersonatedBy' IS NULL
    FOR SHARE OF s, u, m, p`, [orgId, sessionId, userId]);
  const staff = rows[0];
  const role = staff ? toOperationalRole(staff.role) : null;
  if (!staff?.active || !role || !allowedRoles.includes(role)) {
    throw new OperationError(403, "FORBIDDEN", "You do not have active staff access for this operation.");
  }
  const actor = { orgId, userId, role, boothId: role === "admin" ? null : staff.booth_id, name: staff.name };
  if (actor.boothId) await requireBoothAccess(tx, actor, actor.boothId);
  return actor;
}

/** Run an org-scoped read or write with current session, membership and profile locked through commit. */
export async function withAuthorizedTransaction<T>(
  headers: Headers,
  allowedRoles: readonly OperationalRole[],
  run: (tx: Transaction, actor: Actor) => Promise<T>,
): Promise<T> {
  const identity = await verifySession(headers);
  return withTransaction(async (tx) => run(tx, await authorize(tx, identity, allowedRoles)));
}

/** Necessary for booth-targeted operations in addition to role authorization. */
export async function requireBoothAccess(tx: Transaction, actor: Actor, boothId: string) {
  if (!uuidRE.test(boothId)) throw new OperationError(404, "BOOTH_NOT_FOUND", "Booth not found.");
  const { rows } = await tx.query<{ id: string; name: string; active: boolean; type: string; has_prizes: boolean }>(
    "SELECT id, name, active, type, has_prizes FROM carnival.booths WHERE org_id = $1 AND id = $2 FOR SHARE",
    [actor.orgId, boothId],
  );
  const booth = rows[0];
  if (!booth) throw new OperationError(404, "BOOTH_NOT_FOUND", "Booth not found.");
  if (actor.boothId && actor.boothId !== booth.id) {
    throw conflict("WRONG_BOOTH", "This belongs to another booth in this event.", { boothId: booth.id, boothName: booth.name });
  }
  if (!booth.active) throw new OperationError(403, "INACTIVE_BOOTH", "This booth is inactive.");
  return booth;
}
