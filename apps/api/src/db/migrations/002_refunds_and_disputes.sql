-- Refunds and disputes reported by Stripe after the original payment, including
-- refunds issued in the Stripe Dashboard and card disputes.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS stripe_charge_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS stripe_dispute_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS stripe_dispute_status TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS refunded_cents INTEGER NOT NULL DEFAULT 0;

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_payment_status_check
  CHECK (payment_status IN ('UNPAID','PAID','NOT_REQUIRED','REFUND_PENDING','REFUNDED','PARTIALLY_REFUNDED'));

CREATE INDEX IF NOT EXISTS orders_stripe_payment_intent_idx
  ON orders (stripe_payment_intent_id)
  WHERE stripe_payment_intent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_open_dispute_idx
  ON orders (updated_at)
  WHERE stripe_dispute_status IN ('needs_response','warning_needs_response','under_review','warning_under_review');
