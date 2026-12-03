import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertStripeCheckoutMatchesOrder,
  StripeCheckoutMismatchError,
  StripeSessionNotLinkedError,
  stripeCurrency,
} from './stripe';

describe('assertStripeCheckoutMatchesOrder', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const order = {
    stripeCheckoutSessionId: 'cs_test_abc',
    totalCents: 2590,
  };

  it('accepts a paid session that matches the stored id, configured currency, and order total', () => {
    vi.stubEnv('STRIPE_CURRENCY', 'MYR');
    expect(() =>
      assertStripeCheckoutMatchesOrder({
        orderSessionId: order.stripeCheckoutSessionId,
        sessionId: 'cs_test_abc',
        orderTotalCents: 2590,
        sessionAmountTotal: 2590,
        sessionCurrency: 'myr',
        expectedCurrency: stripeCurrency(),
      }),
    ).not.toThrow();
  });

  it('rejects a missing stored session, a different session id, the wrong currency, or a missing/mismatched total', () => {
    expect(() =>
      assertStripeCheckoutMatchesOrder({
        orderSessionId: null,
        sessionId: 'cs_test_abc',
        orderTotalCents: 2590,
        sessionAmountTotal: 2590,
        sessionCurrency: 'myr',
        expectedCurrency: 'myr',
      }),
    ).toThrow(StripeSessionNotLinkedError);

    expect(() =>
      assertStripeCheckoutMatchesOrder({
        orderSessionId: 'cs_test_abc',
        sessionId: 'cs_test_other',
        orderTotalCents: 2590,
        sessionAmountTotal: 2590,
        sessionCurrency: 'myr',
        expectedCurrency: 'myr',
      }),
    ).toThrow(StripeCheckoutMismatchError);

    expect(() =>
      assertStripeCheckoutMatchesOrder({
        orderSessionId: 'cs_test_abc',
        sessionId: 'cs_test_abc',
        orderTotalCents: 2590,
        sessionAmountTotal: 2590,
        sessionCurrency: 'usd',
        expectedCurrency: 'myr',
      }),
    ).toThrow(/currency/);

    expect(() =>
      assertStripeCheckoutMatchesOrder({
        orderSessionId: 'cs_test_abc',
        sessionId: 'cs_test_abc',
        orderTotalCents: 2590,
        sessionAmountTotal: 2500,
        sessionCurrency: 'myr',
        expectedCurrency: 'myr',
      }),
    ).toThrow(/amount/);

    expect(() =>
      assertStripeCheckoutMatchesOrder({
        orderSessionId: 'cs_test_abc',
        sessionId: 'cs_test_abc',
        orderTotalCents: 2590,
        sessionAmountTotal: null,
        sessionCurrency: 'myr',
        expectedCurrency: 'myr',
      }),
    ).toThrow(/amount/);
  });
});
