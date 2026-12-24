const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;
const FIRST_PARTY_ORIGIN = /^https:\/\/([a-z0-9-]+\.)*kickat\.(in|co\.in)$/i;

/** Parses comma, newline or whitespace separated origin lists from the environment. */
export function parseOriginList(...values: Array<string | undefined>): string[] {
  return values
    .join('\n')
    .split(/[\s,]+/)
    .map((origin) => origin.replace(/\/+$/, ''))
    .filter(Boolean);
}

/**
 * Decides whether a browser origin may make credentialed requests.
 *
 * Never add wildcards for shared hosting (*.vercel.app, *.onrender.com): anyone
 * can deploy there, and an allowed origin can call POST /auth/refresh with the
 * visitor's cookie and read the access token. List exact preview URLs in
 * ALLOWED_ORIGINS instead.
 */
export function isOriginAllowed(
  origin: string,
  configuredOrigins: string[],
  isProduction: boolean,
): boolean {
  const cleanOrigin = origin.trim().replace(/\/+$/, '');

  return (
    FIRST_PARTY_ORIGIN.test(cleanOrigin) ||
    configuredOrigins.includes(cleanOrigin) ||
    (!isProduction && LOOPBACK_ORIGIN.test(cleanOrigin))
  );
}
