// APP_URL may list several trusted web origins (comma-separated) for CORS.
// Links sent to customers (email, Stripe redirects) use the first origin.
export function publicAppUrl() {
  const first = (process.env.APP_URL || 'http://localhost:5173').split(',')[0]?.trim();
  return (first || 'http://localhost:5173').replace(/\/+$/, '');
}
