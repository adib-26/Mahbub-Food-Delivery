// APP_URL may list several trusted web origins (comma-separated) for CORS.
// Links sent to customers by email use the first origin.
export function publicAppUrl() {
  const first = (process.env.APP_URL || 'http://localhost:5173').split(',')[0]?.trim();
  return (first || 'http://localhost:5173').replace(/\/+$/, '');
}

// localhost and 127.0.0.1 are the same machine, but browsers treat them as different sites.
const loopbackTwins: Record<string, string> = { localhost: '127.0.0.1', '127.0.0.1': 'localhost' };

/**
 * Web origins allowed to call the API with credentials and to receive Stripe redirects:
 * every APP_URL entry, plus the loopback twin of a localhost or 127.0.0.1 entry.
 */
export function trustedAppOrigins() {
  const origins = new Set<string>();
  for (const entry of (process.env.APP_URL || 'http://localhost:5173').split(',')) {
    const value = entry.trim();
    if (!value) continue;
    try {
      const url = new URL(value);
      origins.add(url.origin);
      const twin = loopbackTwins[url.hostname];
      if (twin) {
        url.hostname = twin;
        origins.add(url.origin);
      }
    } catch {
      origins.add(value.replace(/\/+$/, ''));
    }
  }
  return [...origins];
}

/**
 * Where to send a customer back to after an external page such as Stripe Checkout: the origin
 * they started from when it is trusted, otherwise the public app URL. Returning to the same
 * origin matters because the session cookie and the saved cart belong to that origin.
 */
export function appUrlFor(origin: string | undefined) {
  if (origin && trustedAppOrigins().includes(origin)) return origin;
  return publicAppUrl();
}
