import { betterAuth } from "better-auth";
import { createAccessControl } from "better-auth/plugins/access";
import { organization } from "better-auth/plugins/organization";
import { adminAc, defaultStatements, memberAc, ownerAc } from "better-auth/plugins/organization/access";
import { PostgresDialect, type PostgresDialectConfig } from "kysely";

export const AUTH_SCHEMA = "neon_auth";

const ac = createAccessControl(defaultStatements);
const operationalRole = ac.newRole({});

export function organizationOptions() {
  return organization({
    ac,
    roles: {
      owner: ownerAc,
      admin: adminAc,
      member: memberAc,
      seller: operationalRole,
      booth_staff: operationalRole,
      prize_desk: operationalRole,
      kitchen: operationalRole,
    },
    creatorRole: "owner",
    allowUserToCreateOrganization: false,
  });
}

export function authOptions(pool: PostgresDialectConfig["pool"], baseURL: string, secret: string, provision = false) {
  return {
    appName: "Carnival Operations",
    baseURL,
    secret,
    database: {
      dialect: new PostgresDialect({ pool }),
      type: "postgres" as const,
      schemaName: AUTH_SCHEMA,
      transaction: false,
    },
    advanced: {
      database: { generateId: "uuid" as const },
    },
    emailAndPassword: {
      enabled: true,
      disableSignUp: !provision,
      autoSignIn: !provision,
      minPasswordLength: 12,
    },
    session: {
      cookieCache: { enabled: false },
    },
    logger: { disabled: true },
  };
}

export function createCarnivalAuth(pool: PostgresDialectConfig["pool"], baseURL: string, secret: string, provision = false) {
  return betterAuth({
    ...authOptions(pool, baseURL, secret, provision),
    plugins: [organizationOptions()],
  });
}
