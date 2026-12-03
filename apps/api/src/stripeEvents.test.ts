import { describe, expect, it, vi } from 'vitest';
import { readChargeRefund, readDispute } from './stripe';
import { recordExternalDispute, recordExternalRefund } from './stripeEvents';

const orderId = '11111111-1111-4111-8111-111111111111';

function db(rowCount: number) {
  const query = vi.fn(async () => ({ rowCount }));
  return { query };
}

describe('Stripe refund and dispute events', () => {
  it('reads a full charge refund, including a payment intent sent as an object', () => {
    expect(
      readChargeRefund({
        id: 'ch_123',
        object: 'charge',
        refunded: true,
        amount_refunded: 2590,
        payment_intent: { id: 'pi_123' },
        metadata: { orderId },
        refunds: { data: [{ id: 're_123' }] },
      }),
    ).toEqual({
      orderId,
      paymentIntentId: 'pi_123',
      chargeId: 'ch_123',
      fullyRefunded: true,
      amountRefunded: 2590,
      refundId: 're_123',
    });
  });

  it('ignores a charge that has not been refunded', () => {
    expect(readChargeRefund({ id: 'ch_123', refunded: false, amount_refunded: 0 })).toBeUndefined();
  });

  it('reads a dispute and rejects a status Stripe would not send', () => {
    expect(
      readDispute({
        id: 'dp_123',
        status: 'needs_response',
        payment_intent: 'pi_123',
        charge: 'ch_123',
      }),
    ).toMatchObject({ disputeId: 'dp_123', status: 'needs_response', paymentIntentId: 'pi_123' });
    expect(readDispute({ id: 'dp_123', status: 'Not A Status', payment_intent: 'pi_123' })).toBeUndefined();
  });

  it('marks a matched order refunded and leaves an unknown charge alone', async () => {
    const matched = db(1);
    await expect(
      recordExternalRefund(matched, {
        orderId,
        paymentIntentId: 'pi_123',
        chargeId: 'ch_123',
        fullyRefunded: true,
        amountRefunded: 2590,
        refundId: 're_123',
      }),
    ).resolves.toBe(true);
    expect(matched.query.mock.calls[0][0]).toContain("THEN 'REFUNDED'");
    expect(matched.query.mock.calls[0][1]).toContain(orderId);

    const missing = db(0);
    await expect(
      recordExternalRefund(missing, {
        orderId: null,
        paymentIntentId: null,
        chargeId: null,
        fullyRefunded: true,
        amountRefunded: 100,
        refundId: null,
      }),
    ).resolves.toBe(false);
    expect(missing.query).not.toHaveBeenCalled();
  });

  it('stores a dispute without treating it as a refund', async () => {
    const store = db(1);
    await recordExternalDispute(store, {
      orderId: 'not-a-uuid',
      paymentIntentId: 'pi_123',
      chargeId: 'ch_123',
      disputeId: 'dp_123',
      status: 'lost',
    });
    const [sql, params] = store.query.mock.calls[0];
    expect(sql).toContain('stripe_dispute_status');
    expect(sql).not.toContain('REFUNDED');
    expect(params[0]).toBeNull();
    expect(params).toContain('lost');
  });
});
