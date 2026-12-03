import { afterEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import type { Request, Response } from 'express';
import { handleStripeWebhook } from './routes';
import {
  constructStripeWebhookEvent,
  expireCheckoutSession,
  refundCheckoutPayment,
  StripeConfigError,
  useStripeClient,
} from './stripe';

const webhookSecret = 'whsec_test_secret';
const orderId = 'order_123';
const sessionId = 'cs_test_123';
const paymentIntentId = 'pi_test_123';

type CapturedRequest = { method: string; path: string; body: string; headers: Record<string, string | number> };

function response(status: number, body: unknown) {
  return {
    getStatusCode: () => status,
    getHeaders: () => ({ 'request-id': 'req_test' }),
    getRawResponse: () => body,
    toStream: () => {
      throw new Error('This test client does not stream responses.');
    },
    toJSON: async () => body,
  };
}

function fakeStripe(handler: (request: CapturedRequest) => { status: number; body: unknown }) {
  const calls: CapturedRequest[] = [];
  const client = new Stripe('sk_test_local', {
    httpClient: {
      getClientName: () => 'mahbub-test',
      makeRequest: async (_host, _port, path, method, headers, requestData) => {
        const captured = { method, path, body: requestData, headers: { ...headers } };
        calls.push(captured);
        const result = handler(captured);
        return response(result.status, result.body);
      },
    },
  });
  return { client, calls };
}

function signedEvent(type: string, object: Record<string, unknown>) {
  const payload = JSON.stringify({
    id: 'evt_test_1',
    object: 'event',
    api_version: '2026-04-22.dahlia',
    type,
    data: { object },
  });
  const header = Stripe.webhooks.generateTestHeaderString({ payload, secret: webhookSecret });
  return { payload, header };
}

function webhookResponse() {
  const state: { statusCode: number; body?: unknown } = { statusCode: 200 };
  const res = {
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(body: unknown) {
      state.body = body;
      return res;
    },
  };
  return { state, res: res as unknown as Response };
}

describe('Stripe webhook signatures', () => {
  afterEach(() => {
    useStripeClient(null);
    vi.unstubAllEnvs();
  });

  it('accepts a payload signed the way stripe listen signs it, and rejects a changed body', () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_local');
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', webhookSecret);
    const { client } = fakeStripe(() => ({ status: 200, body: {} }));
    useStripeClient(client);
    const { payload, header } = signedEvent('checkout.session.expired', { id: sessionId, object: 'checkout.session' });

    const event = constructStripeWebhookEvent(payload, header);
    expect(event.type).toBe('checkout.session.expired');
    expect(() => constructStripeWebhookEvent(payload.replace(sessionId, 'cs_test_other'), header)).toThrow(
      /signature/i,
    );
  });

  it('rejects a webhook with no signature before it touches an order', async () => {
    const { state, res } = webhookResponse();
    await handleStripeWebhook({ headers: {}, body: Buffer.from('{}') } as Request, res);
    expect(state.statusCode).toBe(400);
    expect(state.body).toEqual({ error: 'Missing Stripe signature' });
  });

  it('accepts a charge.refunded event that does not refund anything, without looking up an order', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_local');
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', webhookSecret);
    const { client } = fakeStripe(() => ({ status: 200, body: {} }));
    useStripeClient(client);
    const { payload, header } = signedEvent('charge.refunded', {
      id: 'ch_test_123',
      object: 'charge',
      refunded: false,
      amount_refunded: 0,
    });
    const { state, res } = webhookResponse();

    await handleStripeWebhook(
      { headers: { 'stripe-signature': header }, body: Buffer.from(payload) } as unknown as Request,
      res,
    );

    expect(state.statusCode).toBe(200);
    expect(state.body).toEqual({ received: true });
  });

  it('rejects a webhook whose signature does not match the secret', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_local');
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', webhookSecret);
    const { client } = fakeStripe(() => ({ status: 200, body: {} }));
    useStripeClient(client);
    const { payload } = signedEvent('checkout.session.completed', { id: sessionId, object: 'checkout.session' });
    const { state, res } = webhookResponse();

    await handleStripeWebhook(
      {
        headers: { 'stripe-signature': 't=1,v1=not-a-real-signature' },
        body: Buffer.from(payload),
      } as unknown as Request,
      res,
    );

    expect(state.statusCode).toBe(400);
    expect(state.body).toMatchObject({ error: expect.stringMatching(/signature/i) });
  });
});

describe('Stripe refunds and session expiry', () => {
  afterEach(() => {
    useStripeClient(null);
    vi.unstubAllEnvs();
  });

  it('refunds a checkout payment once per order and reuses a refund Stripe already accepted', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_local');
    let createCalls = 0;
    const { client, calls } = fakeStripe((request) => {
      if (request.method === 'POST' && request.path === '/v1/refunds') {
        createCalls += 1;
        if (createCalls === 1) {
          return {
            status: 200,
            body: { id: 're_test_1', object: 'refund', payment_intent: paymentIntentId, status: 'succeeded' },
          };
        }
        return {
          status: 400,
          body: {
            error: {
              code: 'charge_already_refunded',
              type: 'invalid_request_error',
              message: 'Charge already refunded',
            },
          },
        };
      }
      if (request.method === 'GET' && request.path.startsWith('/v1/refunds')) {
        return {
          status: 200,
          body: { object: 'list', data: [{ id: 're_test_1', object: 'refund', payment_intent: paymentIntentId }] },
        };
      }
      if (request.method === 'GET' && request.path === `/v1/checkout/sessions/${sessionId}`) {
        return { status: 200, body: { id: sessionId, object: 'checkout.session', payment_intent: paymentIntentId } };
      }
      return { status: 404, body: { error: { message: `unexpected ${request.method} ${request.path}` } } };
    });
    useStripeClient(client);

    const created = await refundCheckoutPayment({ orderId, paymentIntentId, checkoutSessionId: null });
    expect(created.id).toBe('re_test_1');
    expect(calls[0].headers['Idempotency-Key']).toBe(`mahbub-order-refund-${orderId}`);
    expect(calls[0].body).toContain(`metadata[orderId]=${orderId}`);

    const repeated = await refundCheckoutPayment({ orderId, paymentIntentId: null, checkoutSessionId: sessionId });
    expect(repeated.id).toBe('re_test_1');
    expect(calls.some((call) => call.path === `/v1/checkout/sessions/${sessionId}`)).toBe(true);
  });

  it('expires an open checkout session and reads it back when Stripe will not expire it', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_local');
    const { client } = fakeStripe((request) => {
      if (request.method === 'POST' && request.path === `/v1/checkout/sessions/${sessionId}/expire`) {
        return {
          status: 400,
          body: {
            error: {
              code: 'checkout_session_invalid_state',
              type: 'invalid_request_error',
              message: 'already complete',
            },
          },
        };
      }
      if (request.method === 'GET' && request.path === `/v1/checkout/sessions/${sessionId}`) {
        return {
          status: 200,
          body: { id: sessionId, object: 'checkout.session', payment_status: 'paid', status: 'complete' },
        };
      }
      return { status: 404, body: { error: { message: 'unexpected' } } };
    });
    useStripeClient(client);

    const session = await expireCheckoutSession(sessionId);
    expect(session?.payment_status).toBe('paid');
    expect(session?.id).toBe(sessionId);
  });

  it('returns undefined when the session can neither be expired nor read', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_local');
    const { client } = fakeStripe(() => ({
      status: 500,
      body: { error: { message: 'unavailable', type: 'api_error' } },
    }));
    useStripeClient(client);
    await expect(expireCheckoutSession(sessionId)).resolves.toBeUndefined();
  });

  it('refuses a refund when Stripe is not configured', async () => {
    useStripeClient(null);
    vi.stubEnv('STRIPE_SECRET_KEY', '');
    await expect(refundCheckoutPayment({ orderId, paymentIntentId, checkoutSessionId: null })).rejects.toBeInstanceOf(
      StripeConfigError,
    );
  });
});
