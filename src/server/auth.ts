import "server-only";
import { createCarnivalAuth } from "./auth-config";
import { getPool } from "./db";

export function authEnvironment() {
  const vercelHost = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  const baseURL = process.env.BETTER_AUTH_URL || (vercelHost ? `https://${vercelHost}` : undefined);
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!baseURL || !secret || secret.length < 32) {
    throw new Error("Set BETTER_AUTH_URL and a BETTER_AUTH_SECRET of at least 32 characters.");
  }
  const url = new URL(baseURL);
  if (url.origin !== baseURL || !["http:", "https:"].includes(url.protocol)
    || (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new Error("BETTER_AUTH_URL must be the exact HTTPS origin (HTTP allowed only on loopback).");
  }
  return { baseURL, secret };
}

let instance: ReturnType<typeof createCarnivalAuth> | undefined;
export function getAuth() {
  if (!instance) {
    const { baseURL, secret } = authEnvironment();
    instance = createCarnivalAuth(getPool(), baseURL, secret);
  }
  return instance;
}
