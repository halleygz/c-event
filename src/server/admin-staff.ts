import "server-only";
import { createHmac } from "node:crypto";
import { isAPIError } from "better-auth/api";
import { z } from "zod";
import { authEnvironment } from "./auth";
import { createCarnivalAuth } from "./auth-config";
import { permissions, roles, withAuthorizedTransaction, type Actor } from "./authorization";
import { listBooths, scopedBooth } from "./admin-inventory";
import { sqlState, type Transaction } from "./db";
import { withIdempotentMutation } from "./idempotency";
import { conflict, OperationError } from "./operation-error";

const admin = permissions.administer;
const role = z.enum(roles);
const assignment = { role, boothId: z.uuid().nullable() };
const identity = {
  ...assignment, boothId: assignment.boothId.default(null),
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
};
const createStaff = z.discriminatedUnion("mode", [
  z.strictObject({ ...identity, mode: z.literal("existing") }),
  z.strictObject({ ...identity, mode: z.literal("provision"), name: z.string().trim().min(1).max(120),
    password: z.string().min(12).max(128) }),
]);
const editStaff = z.strictObject({ ...assignment, active: z.boolean() }).partial()
  .refine((value) => Object.keys(value).length > 0);

type Membership = { id: string; userId: string; role: string };
type Staff = Membership & {
  name: string; email: string; boothId: string | null; active: boolean; hasProfile: boolean;
};

function protectedRole(role: string, candidate: string) {
  return role.split(",").map((entry) => entry.trim()).includes(candidate);
}

function canEdit(actor: Actor, owner: boolean, member: Pick<Membership, "userId" | "role">) {
  return member.userId !== actor.userId && !protectedRole(member.role, "owner")
    && (owner || !protectedRole(member.role, "admin"));
}

async function isOwner(tx: Transaction, actor: Actor) {
  const { rows: [member] } = await tx.query<{ role: string }>(
    `SELECT role FROM neon_auth.member WHERE "organizationId" = $1 AND "userId" = $2`,
    [actor.orgId, actor.userId]);
  return member?.role === "owner";
}

export function adminStaff(headers: Headers) {
  return withAuthorizedTransaction(headers, admin, async (tx, actor) => {
    const owner = await isOwner(tx, actor);
    const { rows } = await tx.query<Staff>(`
      SELECT m.id, m."userId", m.role, u.name, u.email, p.booth_id AS "boothId",
        coalesce(p.active, false) AS active, p.user_id IS NOT NULL AS "hasProfile"
      FROM neon_auth.member m JOIN neon_auth."user" u ON u.id = m."userId"
      LEFT JOIN carnival.staff_profiles p ON p.org_id = m."organizationId" AND p.user_id = m."userId"
      WHERE m."organizationId" = $1 ORDER BY lower(u.name), lower(u.email), m.id`, [actor.orgId]);
    return { orgId: actor.orgId, canManageAdmins: owner, booths: await listBooths(tx, actor.orgId),
      rows: rows.map((row) => ({ ...row, editable: canEdit(actor, owner, row) })) };
  });
}

function authOnTransaction(tx: Transaction, provision = false) {
  const { baseURL, secret } = authEnvironment();
  // Better Auth's Kysely adapter can only use the connection that owns the application transaction.
  return createCarnivalAuth({
    options: {}, connect: async () => ({ query: tx.query.bind(tx), release: () => {} }), end: async () => {},
  }, baseURL, secret, provision);
}

const ownerRequired = () => new OperationError(403, "OWNER_REQUIRED", "Only the event owner can assign or manage another administrator.");
const inactiveAssignment = () => conflict("INACTIVE_BOOTH", "Choose an active booth for a new assignment or reactivation.");
const identityExists = () => conflict("IDENTITY_EXISTS", "That email already has a Better Auth identity. Add the existing account instead; its credentials will not change.");

async function upsertProfile(tx: Transaction, orgId: string, userId: string, boothId: string | null, active: boolean) {
  await tx.query(`INSERT INTO carnival.staff_profiles (org_id, user_id, booth_id, active)
      VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, user_id)
      DO UPDATE SET booth_id = excluded.booth_id, active = excluded.active`, [orgId, userId, boothId, active]);
}

async function addStaff(headers: Headers, body: unknown) {
  const input = createStaff.parse(body);
  const { mode, email, role, boothId } = input;
  // A receipt binds the requested password without persisting it or a guessable unkeyed digest.
  const credential = input.mode === "provision" ? {
    name: input.name,
    credentialCommitment: createHmac("sha256", authEnvironment().secret)
      .update("carnival.staff.provision\0").update(input.password).digest("hex"),
  } : null;
  let boothActive = true;
  return withIdempotentMutation(headers, admin, "staff.add", { mode, email, role, boothId, credential },
    async (tx, actor) => {
      if (role === "admin" && !await isOwner(tx, actor)) throw ownerRequired();
      if (boothId) boothActive = (await scopedBooth(tx, actor, boothId)).active;
    }, async (tx, actor) => {
      if (!boothActive) throw inactiveAssignment();
      // Also used by the bootstrap command; concurrent identity creation never resets an existing account.
      await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(107931379, 2)");
      const { rows } = await tx.query<{ id: string; blocked: boolean }>(`
        SELECT id, coalesce((to_jsonb(u)->>'banned')::boolean, false)
          AND coalesce((to_jsonb(u)->>'banExpires')::timestamptz, 'infinity') > now() AS blocked
        FROM neon_auth."user" u WHERE lower(email) = $1 FOR SHARE`, [email]);
      const existing = rows[0];
      const auth = authOnTransaction(tx, mode === "provision");
      let userId: string;
      if (input.mode === "provision") {
        if (existing) throw identityExists();
        try {
          const created = await auth.api.signUpEmail({ body: { name: input.name, email, password: input.password } });
          userId = created.user.id;
        } catch (error) {
          if (sqlState(error) === "23505" || (isAPIError(error) && error.body?.code === "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL")) {
            throw identityExists();
          }
          throw error;
        }
      } else {
        if (!existing || rows.length !== 1 || existing.blocked) {
          throw new OperationError(404, "IDENTITY_UNAVAILABLE", "No eligible email/password identity was found for that address.");
        }
        userId = existing.id;
      }
      const credentialCount = await tx.query(`
        SELECT 1 FROM neon_auth.account WHERE "userId" = $1 AND "accountId" = $1::uuid::text
          AND "providerId" = 'credential' AND password IS NOT NULL`, [userId]);
      if (credentialCount.rowCount !== 1) {
        throw new OperationError(404, "IDENTITY_UNAVAILABLE", "No eligible email/password identity was found for that address.");
      }
      const membership = await tx.query(`SELECT 1 FROM neon_auth.member WHERE "organizationId" = $1 AND "userId" = $2`,
        [actor.orgId, userId]);
      if (membership.rowCount) throw conflict("MEMBER_EXISTS", "This account is already a member of this event. Edit its staff entry instead.");
      let member;
      try {
        // Deliberately server-only API. The active org and role were authorized above.
        member = await auth.api.addMember({ body: { organizationId: actor.orgId, userId, role } });
      } catch (error) {
        if (sqlState(error) === "23505" || (isAPIError(error) &&
          error.body?.code === "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION")) {
          throw conflict("MEMBER_EXISTS", "This account is already a member of this event. Edit its staff entry instead.");
        }
        if (isAPIError(error) && error.body?.code === "ORGANIZATION_MEMBERSHIP_LIMIT_REACHED") {
          throw conflict("MEMBERSHIP_LIMIT", "This event has reached its membership limit.");
        }
        throw error;
      }
      if (!member) throw new Error("Missing membership after Better Auth addition.");
      await upsertProfile(tx, actor.orgId, userId, boothId, true);
      return { id: member.id, userId, role, boothId, active: true };
    });
}

async function updateStaff(headers: Headers, id: string, body: unknown) {
  const input = editStaff.parse(body);
  let member: Membership;
  let profile: { boothId: string | null; active: boolean } | undefined;
  let boothId: string | null;
  let boothActive = true;
  return withIdempotentMutation(headers, admin, "staff.edit", { id, ...input }, async (tx, actor) => {
    const { rows: [target] } = await tx.query<Membership>(`
      SELECT id, "userId", role FROM neon_auth.member WHERE "organizationId" = $1 AND id = $2 FOR NO KEY UPDATE`,
      [actor.orgId, id]);
    if (!target) throw new OperationError(404, "MEMBER_NOT_FOUND", "Member not found.");
    const owner = await isOwner(tx, actor);
    if (!canEdit(actor, owner, target)) {
      if (target.userId === actor.userId || protectedRole(target.role, "owner")) {
        throw new OperationError(403, "PROTECTED_MEMBER", "You cannot edit your own membership or an event owner.");
      }
      throw ownerRequired();
    }
    if (input.role === "admin" && !owner) throw ownerRequired();
    member = target;
    const { rows: [current] } = await tx.query<NonNullable<typeof profile>>(`
      SELECT booth_id AS "boothId", active FROM carnival.staff_profiles WHERE org_id = $1 AND user_id = $2 FOR UPDATE`,
      [actor.orgId, target.userId]);
    profile = current;
    boothId = input.boothId === undefined ? profile?.boothId ?? null : input.boothId;
    if (boothId) boothActive = (await scopedBooth(tx, actor, boothId)).active;
  }, async (tx, actor) => {
    const active = input.active ?? profile?.active ?? false;
    if (!boothActive && (boothId !== profile?.boothId || (active && !profile?.active))) throw inactiveAssignment();
    if (input.role && input.role !== member.role) {
      const updated = await authOnTransaction(tx).api.updateMemberRole({
        headers, body: { memberId: id, role: input.role, organizationId: actor.orgId },
      });
      if (updated.role !== input.role) throw new Error("Better Auth did not apply the requested role.");
    }
    await upsertProfile(tx, actor.orgId, member.userId, boothId, active);
    return { id, userId: member.userId, role: input.role ?? member.role, boothId, active };
  });
}

export const changeStaff = (headers: Headers, id: string | null, body: unknown) =>
  id ? updateStaff(headers, id, body) : addStaff(headers, body);
