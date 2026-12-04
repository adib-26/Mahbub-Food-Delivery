import Stripe from 'stripe';
import { appUrlFor } from './config';

const checkoutExpiryMinutes = Math.min(180, Math.max(30, Number(process.env.STRIPE_CHECKOUT_EXPIRES_MINUTES) || 30));

let stripeClient: Stripe | undefined;
let stripeClientOverridden = false;

export function isStripeConfigured() {
  return Boolean(process.env.STRIPE_SECRET_KEY?.trim());
}

export function isStripeWebhookConfigured() {
  return Boolean(process.env.STRIPE_WEBHOOK_SECRET?.trim());
}

export function stripePublishableKey() {
  return process.env.STRIPE_PUBLISHABLE_KEY?.trim() || null;
}

export function stripeCurrency() {
  return (process.env.STRIPE_CURRENCY?.trim() || 'myr').toLowerCase();
}

/** Installs a Stripe client for tests. Pass null to use the normal client again. */
export function useStripeClient(client: Stripe | null) {
  stripeClientOverridden = client !== null;
  stripeClient = client ?? undefined;
}

export function getStripe() {
  if (stripeClientOverridden) return stripeClient;
  const secret = process.env.STRIPE_SECRET_KEY?.trim();
  if (!secret) return undefined;
  if (!stripeClient) stripeClient = new Stripe(secret);
  return stripeClient;
}

export class StripeConfigError extends Error {
  constructor(message = 'Stripe is not configured. Add STRIPE_SECRET_KEY to the API environment.') {
    super(message);
    this.name = 'StripeConfigError';
  }
}

export class StripeSessionNotLinkedError extends Error {
  constructor(message = 'Stripe checkout session is not linked to this order yet.') {
    super(message);
    this.name = 'StripeSessionNotLinkedError';
  }
}

export class StripeCheckoutMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StripeCheckoutMismatchError';
  }
}

export function assertStripeCheckoutMatchesOrder(input: {
  orderSessionId: string | null | undefined;
  sessionId: string;
  orderTotalCents: number;
  sessionAmountTotal: number | null | undefined;
  sessionCurrency: string | null | undefined;
  expectedCurrency: string;
}) {
  if (!input.orderSessionId) throw new StripeSessionNotLinkedError();
  if (input.orderSessionId !== input.sessionId) {
    throw new StripeCheckoutMismatchError('Stripe checkout session does not match this order.');
  }
  if (!input.sessionCurrency || input.sessionCurrency.toLowerCase() !== input.expectedCurrency.toLowerCase()) {
    throw new StripeCheckoutMismatchError('Stripe payment currency does not match this order.');
  }
  if (typeof input.sessionAmountTotal !== 'number' || input.sessionAmountTotal !== input.orderTotalCents) {
    throw new StripeCheckoutMismatchError('Stripe payment amount does not match this order.');
  }
}

export async function createOrderCheckoutSession(input: {
  orderId: string;
  userId: string;
  email?: string;
  restaurantName: string;
  totalCents: number;
  itemSummary: string;
  /** Origin of the page that started checkout. Stripe sends the customer back there when it is trusted. */
  returnOrigin?: string;
}) {
  const stripe = getStripe();
  if (!stripe) throw new StripeConfigError();
  const appUrl = appUrlFor(input.returnOrigin);
  const expiresAt = Math.floor(Date.now() / 1000) + checkoutExpiryMinutes * 60;
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    ...(input.email ? { customer_email: input.email } : {}),
    client_reference_id: input.orderId,
    expires_at: expiresAt,
    metadata: { orderId: input.orderId, userId: input.userId },
    payment_intent_data: { metadata: { orderId: input.orderId, userId: input.userId } },
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: stripeCurrency(),
          unit_amount: input.totalCents,
          product_data: {
            name: `Mahbub · ${input.restaurantName}`,
            description: input.itemSummary.slice(0, 500) || 'Food delivery order',
          },
        },
      },
    ],
    success_url: `${appUrl}/?checkout=success&order=${encodeURIComponent(input.orderId)}&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${appUrl}/?checkout=cancelled&order=${encodeURIComponent(input.orderId)}`,
  });
  if (!session.url) throw new Error('Stripe did not return a checkout URL.');
  return { sessionId: session.id, url: session.url, expiresAt: new Date(expiresAt * 1000) };
}

export function constructStripeWebhookEvent(rawBody: Buffer | string, signature: string) {
  const stripe = getStripe();
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!stripe || !secret) throw new StripeConfigError('Stripe webhook signing secret is not configured.');
  return stripe.webhooks.constructEvent(rawBody, signature, secret);
}

/**
 * Closes an open Checkout Session so the customer can no longer pay on it, and returns
 * the session's latest state. A session that already completed cannot be expired, so the
 * caller must check `payment_status` on the result. Returns undefined when Stripe is not
 * configured or cannot be reached; callers then rely on the paid-after-cancel refund path.
 */
export async function expireCheckoutSession(sessionId: string) {
  const stripe = getStripe();
  if (!stripe) return undefined;
  try {
    return await stripe.checkout.sessions.expire(sessionId);
  } catch {
    try {
      return await stripe.checkout.sessions.retrieve(sessionId);
    } catch (error) {
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'stripe_session_expire_failed',
          sessionId,
          error: error instanceof Error ? error.message : 'Unknown error',
        }),
      );
      return undefined;
    }
  }
}

export type ExternalRefund = {
  orderId: string | null;
  paymentIntentId: string | null;
  chargeId: string | null;
  fullyRefunded: boolean;
  amountRefunded: number;
  refundId: string | null;
};

export type ExternalDispute = {
  orderId: string | null;
  paymentIntentId: string | null;
  chargeId: string | null;
  disputeId: string;
  status: string;
};

function stripeObjectId(value: unknown) {
  if (typeof value === 'string' && value) return value;
  if (value && typeof value === 'object' && 'id' in value && typeof value.id === 'string' && value.id) return value.id;
  return null;
}

function metadataOrderId(value: unknown) {
  if (!value || typeof value !== 'object' || !('orderId' in value)) return null;
  return typeof value.orderId === 'string' && value.orderId ? value.orderId : null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

/** Reads a charge.refunded payload. Undefined when the charge has no refund to record. */
export function readChargeRefund(value: unknown): ExternalRefund | undefined {
  const charge = asRecord(value);
  if (!charge) return undefined;
  const amountRefunded =
    typeof charge.amount_refunded === 'number' && charge.amount_refunded > 0 ? charge.amount_refunded : 0;
  const fullyRefunded = charge.refunded === true;
  if (!fullyRefunded && amountRefunded === 0) return undefined;
  const refunds = charge.refunds;
  const refundList =
    refunds && typeof refunds === 'object' && 'data' in refunds && Array.isArray(refunds.data) ? refunds.data : [];
  const refundId = refundList.map(stripeObjectId).find((id): id is string => Boolean(id)) ?? null;
  return {
    orderId: metadataOrderId(charge.metadata),
    paymentIntentId: stripeObjectId(charge.payment_intent),
    chargeId: typeof charge.id === 'string' ? charge.id : null,
    fullyRefunded,
    amountRefunded,
    refundId,
  };
}

/** Reads a dispute webhook. Undefined when the status is not a Stripe dispute status. */
export function readDispute(value: unknown): ExternalDispute | undefined {
  const dispute = asRecord(value);
  if (!dispute) return undefined;
  const status = typeof dispute.status === 'string' ? dispute.status : '';
  const disputeId = typeof dispute.id === 'string' ? dispute.id : '';
  if (!disputeId || !/^[a-z_]{1,40}$/.test(status)) return undefined;
  return {
    orderId: metadataOrderId(dispute.metadata),
    paymentIntentId: stripeObjectId(dispute.payment_intent),
    chargeId: stripeObjectId(dispute.charge),
    disputeId,
    status,
  };
}

function errorCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

/** Refunds the full Checkout payment for an order. Safe to retry: Stripe deduplicates by order. */
export async function refundCheckoutPayment(input: {
  orderId: string;
  paymentIntentId: string | null;
  checkoutSessionId: string | null;
}) {
  const stripe = getStripe();
  if (!stripe) throw new StripeConfigError();
  let paymentIntentId = input.paymentIntentId;
  if (!paymentIntentId && input.checkoutSessionId) {
    const session = await stripe.checkout.sessions.retrieve(input.checkoutSessionId);
    paymentIntentId =
      typeof session.payment_intent === 'string' ? session.payment_intent : (session.payment_intent?.id ?? null);
  }
  if (!paymentIntentId) throw new Error('No Stripe payment is linked to this order.');
  try {
    return await stripe.refunds.create(
      { payment_intent: paymentIntentId, metadata: { orderId: input.orderId } },
      { idempotencyKey: `mahbub-order-refund-${input.orderId}` },
    );
  } catch (error) {
    // A refund made elsewhere (for example in the Stripe Dashboard) still settles the order.
    if (errorCode(error) === 'charge_already_refunded') {
      const existing = await stripe.refunds.list({ payment_intent: paymentIntentId, limit: 1 });
      if (existing.data[0]) return existing.data[0];
    }
    throw error;
  }
}
