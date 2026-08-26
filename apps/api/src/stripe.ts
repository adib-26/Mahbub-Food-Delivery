import Stripe from 'stripe';

const checkoutExpiryMinutes = Math.min(180, Math.max(30, Number(process.env.STRIPE_CHECKOUT_EXPIRES_MINUTES) || 30));

let stripeClient: Stripe | undefined;

export function isStripeConfigured() {
  return Boolean(process.env.STRIPE_SECRET_KEY?.trim());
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
  const appUrl = (process.env.APP_URL || 'http://localhost:5173').replace(/\/+$/, '');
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
