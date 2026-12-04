// Same origin by default: in development Vite forwards /api to the API (see vite.config.ts), so
// the refresh cookie is first-party on whatever host the app is opened. Production builds that
// call an API on another origin set VITE_API_URL.
const API = import.meta.env.VITE_API_URL || '/api';

type ErrorPayload = { error?: string };

/**
 * Dispatched on window when this tab's session ends without the user signing out here:
 * the refresh cookie expired or was revoked, or the user signed out in another tab.
 */
export const SESSION_ENDED_EVENT = 'mahbub:session-ended';
export type SessionEndReason = 'expired' | 'signed-out-elsewhere';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

// The refresh token is an HttpOnly cookie that scripts cannot read. The short-lived access
// token stays in memory only, so nothing that grants access is kept in browser storage.
let accessToken: string | null = null;
// False once this tab knows there is no session, so it stops trying to restore one.
let sessionMayExist = true;

// Builds before the cookie change kept tokens in localStorage. Remove any that are left.
try {
  localStorage.removeItem('accessToken');
  localStorage.removeItem('refreshToken');
} catch {
  /* Storage can be unavailable (for example in some private modes). */
}

const sessionChannel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('mahbub-session');
sessionChannel?.addEventListener('message', (event) => {
  if (event.data !== 'signed-out' || !accessToken) return;
  endSession('signed-out-elsewhere');
});

function endSession(reason: SessionEndReason) {
  accessToken = null;
  sessionMayExist = false;
  window.dispatchEvent(new CustomEvent<SessionEndReason>(SESSION_ENDED_EVENT, { detail: reason }));
}

/** Call with the access token from a successful sign-in. The API has already set the refresh cookie. */
export function startSession(token: string) {
  accessToken = token;
  sessionMayExist = true;
}

/** Forgets the in-memory session without contacting the API. */
export function clearSession() {
  accessToken = null;
  sessionMayExist = false;
}

/** Revokes the refresh cookie on the server and signs out every open tab. */
export async function signOut() {
  clearSession();
  sessionChannel?.postMessage('signed-out');
  await fetch(`${API}/auth/logout`, { method: 'POST', credentials: 'include' }).catch(() => undefined);
}

type RefreshOutcome = 'refreshed' | 'expired' | 'unavailable';
let refreshInFlight: Promise<RefreshOutcome> | null = null;

async function requestNewAccessToken(): Promise<RefreshOutcome> {
  try {
    const response = await fetch(`${API}/auth/refresh`, { method: 'POST', credentials: 'include' });
    if (response.ok) {
      accessToken = ((await response.json()) as { accessToken: string }).accessToken;
      return 'refreshed';
    }
    return response.status === 401 ? 'expired' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

// Every refresh rotates the cookie, which all tabs share. A cross-tab lock makes the tabs
// refresh one at a time, so each sends the cookie the previous tab just received. Without
// Web Locks, a tab that loses the race retries once after the winner has stored the cookie.
async function refreshWithCookie(): Promise<RefreshOutcome> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request('mahbub-session-refresh', requestNewAccessToken);
  }
  const first = await requestNewAccessToken();
  if (first !== 'expired') return first;
  await new Promise((resolve) => setTimeout(resolve, 500));
  return requestNewAccessToken();
}

/** One refresh at a time per tab; concurrent callers share the result. */
function refreshSession(): Promise<RefreshOutcome> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = refreshWithCookie().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

function send(path: string, options: RequestInit, token: string | null) {
  return fetch(`${API}${path}`, {
    ...options,
    // Only the /auth routes use the refresh cookie (and only they receive it, by its Path).
    credentials: path.startsWith('/auth/') ? 'include' : 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });
}

async function authorizedFetch(path: string, options: RequestInit = {}) {
  // /auth routes answer 401 for a wrong password, which is not an expired session.
  if (path.startsWith('/auth/')) return send(path, options, null);
  if (!accessToken && sessionMayExist) {
    // First request after a page load: restore the session from the refresh cookie.
    const restored = await refreshSession();
    if (restored === 'expired') sessionMayExist = false;
    // The API is unreachable or busy (restarting, rate limited). The cookie may still be valid,
    // so this is a connection problem; answering "signed out" would make the user sign in again.
    else if (restored === 'unavailable') throw new Error('Session could not be restored right now');
  }
  const tokenUsed = accessToken;
  const response = await send(path, options, tokenUsed);
  if (response.status !== 401 || !tokenUsed) return response;
  // The access token expired (they last 15 minutes). Another request may already have renewed it.
  if (accessToken && accessToken !== tokenUsed) return send(path, options, accessToken);
  const outcome = await refreshSession();
  if (outcome === 'refreshed' && accessToken) return send(path, options, accessToken);
  if (outcome === 'expired') endSession('expired');
  return response;
}

async function errorFrom(response: Response, fallback: string) {
  const body = (await response.json().catch(() => ({}))) as ErrorPayload;
  return new ApiError(body.error || fallback, response.status);
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await authorizedFetch(path, options).catch(() => {
    throw new ApiError('Unable to reach Mahbub. Check your connection and try again.', 0);
  });
  if (!response.ok) throw await errorFrom(response, 'Request failed. Please try again.');
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export async function downloadAuthenticatedCsv(path: string, fallbackFilename: string): Promise<void> {
  const response = await authorizedFetch(path, { headers: { Accept: 'text/csv' } }).catch(() => {
    throw new ApiError('Unable to reach Mahbub. Check your connection and try again.', 0);
  });
  if (!response.ok) throw await errorFrom(response, 'Unable to export CSV right now.');

  const disposition = response.headers.get('Content-Disposition') || '';
  const match = disposition.match(/filename="?([^";]+)"?/i);
  const filename = match?.[1] || fallbackFilename;
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
