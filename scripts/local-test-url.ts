export function isLocalPostgres(value: string): boolean {
  try {
    const url = new URL(value);
    return ["postgresql:", "postgres:"].includes(url.protocol)
      && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
      && url.pathname.length > 1
      && url.search === "";
  } catch {
    return false;
  }
}
