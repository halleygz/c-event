import { parseArgs } from "node:util";
import { z } from "zod";
import { authEnvironment } from "../src/server/auth";
import { createCarnivalAuth } from "../src/server/auth-config";
import { getPool, withTransaction } from "../src/server/db";

class BootstrapError extends Error {}

async function options() {
  try {
    const { values } = parseArgs({
      options: {
        email: { type: "string" },
        "org-slug": { type: "string" },
        "org-name": { type: "string" },
        provision: { type: "boolean", default: false },
        name: { type: "string" },
      },
    });
    const email = z.email().max(254).parse(values.email?.trim().toLowerCase());
    const slug = z.string().min(1).max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).parse(values["org-slug"]);
    const orgName = z.string().min(1).max(120).parse(values["org-name"]?.trim());
    const name = values.provision ? z.string().min(1).max(120).parse(values.name?.trim()) : undefined;
    if (!values.provision && values.name) throw new BootstrapError("--name requires --provision.");
    if (values.provision && process.stdin.isTTY) {
      throw new BootstrapError("Pipe a newly provisioned password via stdin from a protected source; do not put it in command arguments.");
    }
    const password = values.provision
      ? z.string().min(12).max(128).parse((await Bun.stdin.text()).replace(/\r?\n$/, ""))
      : undefined;
    return { email, slug, orgName, name, password };
  } catch (error) {
    if (error instanceof BootstrapError) throw error;
    throw new BootstrapError("Usage: bun run operator:bootstrap --email EMAIL --org-slug SLUG --org-name NAME [--provision --name NAME] (new passwords: 12–128 characters via stdin).");
  }
}

async function bootstrap() {
  const { email, slug, orgName, name, password } = await options();
  const { baseURL, secret } = authEnvironment();
  return withTransaction(async (tx) => {
    await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(107931379, 2)");
    // Better Auth runs on the same checked-out PostgreSQL connection; its adapter
    // does not own/commit this outer transaction or release the client.
    const auth = createCarnivalAuth({
      options: {},
      connect: async () => ({ query: tx.query.bind(tx), release: () => {} }),
      end: async () => {},
    }, baseURL, secret, password !== undefined);
    const { rows: identities } = await tx.query<{ id: string; blocked: boolean }>(`
      SELECT id, coalesce((to_jsonb(u)->>'banned')::boolean, false)
        AND coalesce((to_jsonb(u)->>'banExpires')::timestamptz, 'infinity') > now() AS blocked
      FROM neon_auth."user" u WHERE lower(email) = $1 FOR SHARE`, [email]);
    if (identities.length > 1 || identities[0]?.blocked) {
      throw new BootstrapError("Ambiguous or banned identity. Review the existing accounts before bootstrapping.");
    }
    let userId = identities[0]?.id;
    if (userId && password !== undefined) throw new BootstrapError("Account already exists. Rerun without --provision to reuse its original credentials.");
    if (!userId && (!name || !password)) throw new BootstrapError("No matching Better Auth identity. Provision deliberately with --provision --name and supply a password via stdin.");
    if (!userId && name && password) {
      const result = await auth.api.signUpEmail({ body: { email, name, password } });
      userId = result.user.id;
    }
    if (!userId) throw new BootstrapError("An existing or newly provisioned credential identity is required.");
    const { rowCount } = await tx.query(`
      SELECT 1 FROM neon_auth.account WHERE "userId" = $1 AND "accountId" = $1::uuid::text
        AND "providerId" = 'credential' AND password IS NOT NULL`, [userId]);
    if (rowCount !== 1) throw new BootstrapError("The Better Auth identity must have exactly one existing email/password credential. No password reset was attempted.");

    const { rows: [existing] } = await tx.query<{ id: string; name: string }>(
      "SELECT id, name FROM neon_auth.organization WHERE slug = $1 FOR UPDATE", [slug]);
    let orgId: string;
    if (existing) {
      if (existing.name !== orgName) throw new BootstrapError("The slug is already in use by an organization with a different name.");
      const { rows: [membership] } = await tx.query<{ role: string }>(`
        SELECT role FROM neon_auth.member WHERE "organizationId" = $1 AND "userId" = $2 FOR SHARE`, [existing.id, userId]);
      if (membership?.role !== "owner") {
        throw new BootstrapError("An existing organization can only be bootstrapped for its existing owner; this command never changes existing roles.");
      }
      orgId = existing.id;
    } else {
      const organization = await auth.api.createOrganization({ body: { name: orgName, slug, userId } });
      if (!organization?.id) throw new BootstrapError("Better Auth did not create the organization.");
      orgId = organization.id;
    }
    const { rows: [staff] } = await tx.query<{ active: boolean }>(`
      SELECT active FROM carnival.staff_profiles WHERE org_id = $1 AND user_id = $2 FOR UPDATE`, [orgId, userId]);
    if (staff?.active === false) throw new BootstrapError("The existing owner profile is disabled. Bootstrap never reactivates a suspended profile.");
    if (!staff) await tx.query("INSERT INTO carnival.staff_profiles (org_id, user_id) VALUES ($1, $2)", [orgId, userId]);
    return orgId;
  });
}

try {
  const orgId = await bootstrap();
  console.log(`Operator ready for organization ${orgId}. Sign in and select this organization.`);
} catch (error) {
  console.error(error instanceof BootstrapError ? error.message
    : "Bootstrap failed. Check Better Auth environment, migration state, and target permissions. No account, credential, or database detail is logged.");
  process.exitCode = 1;
} finally {
  if (process.env.DB_URL) await getPool().end();
}
