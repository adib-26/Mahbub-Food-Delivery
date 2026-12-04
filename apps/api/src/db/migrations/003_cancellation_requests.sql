-- After a restaurant accepts an order, the customer can ask it to cancel. The restaurant
-- approves (the order is cancelled and a card payment refunded in full) or declines with a
-- reason. One request per order; the customer can withdraw it before the restaurant answers.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancellation_request_status TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancellation_request_reason TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancellation_requested_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancellation_responded_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancellation_response_note TEXT;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_cancellation_request_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_cancellation_request_status_check
  CHECK (cancellation_request_status IN ('PENDING','APPROVED','DECLINED','WITHDRAWN'));
CREATE INDEX IF NOT EXISTS orders_open_cancellation_request_idx
  ON orders (restaurant_id, cancellation_requested_at)
  WHERE cancellation_request_status = 'PENDING';

-- Timeline entries that do not change the order status (a cancellation request and its
-- answer) say what happened, so the timeline does not show them as another "Accepted".
ALTER TABLE order_status_events ADD COLUMN IF NOT EXISTS kind TEXT;
ALTER TABLE order_status_events DROP CONSTRAINT IF EXISTS order_status_events_kind_check;
ALTER TABLE order_status_events ADD CONSTRAINT order_status_events_kind_check
  CHECK (kind IN ('CANCELLATION_REQUESTED','CANCELLATION_WITHDRAWN','CANCELLATION_DECLINED'));

-- Customers are told when a restaurant declines their cancellation request.
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('ORDER_PLACED','ORDER_ACCEPTED','RIDER_ASSIGNED','DELIVERED','ORDER_CANCELLED','PROMOTION','CANCELLATION_DECLINED'));
