/**
 * Cash on delivery limits. A cash order costs the restaurant time and food before anyone has
 * paid, so a customer who keeps cancelling cash orders pays by card for a while:
 *
 * - CASH_CANCELLATION_LIMIT (default 3) cancelled cash orders within
 *   CASH_CANCELLATION_WINDOW_DAYS (default 7) pause cash on delivery until the cancellation
 *   that reached the limit is older than the window. Only cancellations the customer caused
 *   count: cancelling the order, or the restaurant agreeing to their cancellation request.
 * - At most CASH_ACTIVE_ORDER_LIMIT (default 3) cash orders can be in progress at once.
 *
 * Card payment stays available. Setting a limit to 0 switches it off.
 */

export type CashOrderPolicy = { cancellationLimit: number; windowDays: number; activeOrderLimit: number };

export type CashOrderStanding = CashOrderPolicy & {
  available: boolean;
  /** Why cash on delivery is unavailable, written for the customer. */
  reason: string | null;
  /** When a pause caused by cancellations ends. */
  availableAgainAt: string | null;
  recentCancellations: number;
  activeOrders: number;
};

function nonNegativeInteger(value: string | undefined, fallback: number) {
  if (!value?.trim()) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

export function cashOrderPolicy(env: Record<string, string | undefined> = process.env): CashOrderPolicy {
  return {
    cancellationLimit: nonNegativeInteger(env.CASH_CANCELLATION_LIMIT, 3),
    windowDays: Math.max(1, nonNegativeInteger(env.CASH_CANCELLATION_WINDOW_DAYS, 7)),
    activeOrderLimit: nonNegativeInteger(env.CASH_ACTIVE_ORDER_LIMIT, 3),
  };
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

// Customers are in Malaysia, like the restaurants' business hours.
const malaysiaDateTime = new Intl.DateTimeFormat('en-MY', {
  timeZone: 'Asia/Kuala_Lumpur',
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
});

/**
 * `cancellations` are the times the customer cancelled cash orders, in any order.
 * `activeOrders` counts their cash orders that are not yet delivered or cancelled.
 */
export function cashOrderStanding(
  input: { cancellations: Date[]; activeOrders: number; now?: Date },
  policy: CashOrderPolicy = cashOrderPolicy(),
): CashOrderStanding {
  const now = (input.now ?? new Date()).getTime();
  const windowMs = policy.windowDays * 24 * 60 * 60 * 1000;
  const recent = input.cancellations
    .filter((at) => now - at.getTime() < windowMs)
    .sort((first, second) => second.getTime() - first.getTime());
  const standing = { ...policy, recentCancellations: recent.length, activeOrders: input.activeOrders };
  if (policy.cancellationLimit > 0 && recent.length >= policy.cancellationLimit) {
    // Newest first, so this is the cancellation that reached the limit. Once it leaves the
    // window, fewer than the limit remain.
    const availableAgain = new Date(recent[policy.cancellationLimit - 1].getTime() + windowMs);
    return {
      ...standing,
      available: false,
      availableAgainAt: availableAgain.toISOString(),
      reason: `Cash on delivery is paused because you cancelled ${plural(recent.length, 'cash order')} in the last ${plural(policy.windowDays, 'day')}. You can pay by card, and cash on delivery is available again from ${malaysiaDateTime.format(availableAgain)}.`,
    };
  }
  if (policy.activeOrderLimit > 0 && input.activeOrders >= policy.activeOrderLimit) {
    return {
      ...standing,
      available: false,
      availableAgainAt: null,
      reason: `You already have ${plural(input.activeOrders, 'cash order')} in progress, the most allowed at once. Pay by card, or wait until one of them is delivered.`,
    };
  }
  return { ...standing, available: true, availableAgainAt: null, reason: null };
}
