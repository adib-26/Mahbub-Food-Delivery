import { z } from 'zod';
import type { ExternalDispute, ExternalRefund } from './stripe';

type Sql = {
  query: (text: string, values?: unknown[]) => Promise<{ rowCount: number | null }>;
};

function orderIdOrNull(value: string | null) {
  return value && z.uuid().safeParse(value).success ? value : null;
}

/**
 * Records a refund Stripe reported, including one made in the Dashboard.
 * A full refund becomes REFUNDED. A partial refund stays REFUNDED if it already is.
 * Returns false when no stored order matches the charge.
 */
export async function recordExternalRefund(db: Sql, refund: ExternalRefund) {
  const orderId = orderIdOrNull(refund.orderId);
  if (!orderId && !refund.paymentIntentId && !refund.chargeId) return false;
  const updated = await db.query(
    `UPDATE orders
        SET stripe_charge_id = COALESCE($3, stripe_charge_id),
            stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, $2),
            stripe_refund_id = COALESCE($4, stripe_refund_id),
            refunded_cents = GREATEST(refunded_cents, $5),
            payment_status = CASE
              WHEN $6 THEN 'REFUNDED'
              -- A full refund we requested is still on its way: keep it pending so the retry
              -- job finishes it, rather than reading an earlier partial refund as the outcome.
              WHEN payment_status IN ('REFUNDED', 'REFUND_PENDING') THEN payment_status
              ELSE 'PARTIALLY_REFUNDED'
            END,
            refunded_at = CASE WHEN $6 THEN COALESCE(refunded_at, now()) ELSE refunded_at END,
            updated_at = now()
      WHERE payment_method = 'STRIPE'
        AND (
          ($1::uuid IS NOT NULL AND id = $1::uuid)
          OR ($2::text IS NOT NULL AND stripe_payment_intent_id = $2)
          OR ($3::text IS NOT NULL AND stripe_charge_id = $3)
        )`,
    [orderId, refund.paymentIntentId, refund.chargeId, refund.refundId, refund.amountRefunded, refund.fullyRefunded],
  );
  return (updated.rowCount ?? 0) > 0;
}

/** Records the latest dispute state. Does not move money; charge.refunded does that. */
export async function recordExternalDispute(db: Sql, dispute: ExternalDispute) {
  const orderId = orderIdOrNull(dispute.orderId);
  if (!orderId && !dispute.paymentIntentId && !dispute.chargeId) return false;
  const updated = await db.query(
    `UPDATE orders
        SET stripe_dispute_id = $4,
            stripe_dispute_status = $5,
            stripe_charge_id = COALESCE($3, stripe_charge_id),
            stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, $2),
            updated_at = now()
      WHERE payment_method = 'STRIPE'
        AND (
          ($1::uuid IS NOT NULL AND id = $1::uuid)
          OR ($2::text IS NOT NULL AND stripe_payment_intent_id = $2)
          OR ($3::text IS NOT NULL AND stripe_charge_id = $3)
        )`,
    [orderId, dispute.paymentIntentId, dispute.chargeId, dispute.disputeId, dispute.status],
  );
  return (updated.rowCount ?? 0) > 0;
}
