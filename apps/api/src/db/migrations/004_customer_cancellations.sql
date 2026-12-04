-- When the customer caused the cancellation of an order the restaurant had received: they
-- cancelled it, or the restaurant agreed to their cancellation request. Rejections and
-- cancellations by the restaurant, automatic expiry, and card checkouts left unpaid are not
-- recorded here. The cash-on-delivery limits count these for cash orders.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_cancelled_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS orders_customer_cancelled_cash_idx
  ON orders (user_id, customer_cancelled_at)
  WHERE customer_cancelled_at IS NOT NULL AND payment_method = 'CASH';

-- Earlier cancellations by the customer, taken from the order timeline, where the customer is
-- the actor of the cancellation. Unpaid card checkouts are cancelled by the system instead.
UPDATE orders o
SET customer_cancelled_at = cancelled.at
FROM (
  SELECT e.order_id, MIN(e.created_at) AS at
  FROM order_status_events e
  JOIN orders placed ON placed.id = e.order_id
  WHERE e.status = 'CANCELLED' AND e.actor_user_id = placed.user_id
  GROUP BY e.order_id
) cancelled
WHERE o.id = cancelled.order_id AND o.status = 'CANCELLED' AND o.customer_cancelled_at IS NULL;
