import Stripe from 'stripe';
import { publicAppUrl } from './config';

const checkoutExpiryMinutes = Math.min(180, Math.max(30, Number(process.env.STRIPE_CHECKOUT_EXPIRES_MINUTES) || 30));

let stripeClient: Stripe | undefined;

export function isStripeConfigured() {
  return Boolean(process.env.STRIPE_SECRET_KEY?.trim());
}

export function isStripeWebhookConfigured() {
  return Boolean(process.env.STRIPE_WEBHOOK_SECRET?.trim());
}

export function stripePublishableKey() {
  return process.env.STRIPE_PUBLISHABLE_KEY?.trim() || null;
}

export function getStripe() {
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

export async function createOrderCheckoutSession(input: {
  orderId: string;
  userId: string;
  email?: string;
  restaurantName: string;
  totalCents: number;
  itemSummary: string;
}) {
  const stripe = getStripe();
  if (!stripe) throw new StripeConfigError();
  const appUrl = publicAppUrl();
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
          currency: (process.env.STRIPE_CURRENCY || 'myr').toLowerCase(),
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
      console.error(JSON.stringify({ level: 'error', event: 'stripe_session_expire_failed', sessionId, error: error instanceof Error ? error.message : 'Unknown error' }));
      return undefined;
    }
  }
}

function errorCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}

/** Refunds the full Checkout payment for an order. Safe to retry: Stripe deduplicates by order. */
export async function refundCheckoutPayment(input: { orderId: string; paymentIntentId: string | null; checkoutSessionId: string | null }) {
  const stripe = getStripe();
  if (!stripe) throw new StripeConfigError();
  let paymentIntentId = input.paymentIntentId;
  if (!paymentIntentId && input.checkoutSessionId) {
    const session = await stripe.checkout.sessions.retrieve(input.checkoutSessionId);
    paymentIntentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null;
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
