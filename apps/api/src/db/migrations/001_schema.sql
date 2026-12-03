CREATE EXTENSION IF NOT EXISTS pgcrypto; CREATE EXTENSION IF NOT EXISTS citext;
DO $$ BEGIN CREATE TYPE user_role AS ENUM ('CUSTOMER','RESTAURANT','RIDER','ADMIN'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE order_status AS ENUM ('PENDING','CONFIRMED','PREPARING','READY','PICKED_UP','DELIVERED','CANCELLED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE IF NOT EXISTS users (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), email CITEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, full_name TEXT NOT NULL, phone TEXT, role user_role NOT NULL DEFAULT 'CUSTOMER', is_authority_admin BOOLEAN NOT NULL DEFAULT false, email_verified_at TIMESTAMPTZ, loyalty_points INT NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_authority_admin BOOLEAN NOT NULL DEFAULT false;
-- Authority access is an additional capability, not a replacement for the user's customer account.
UPDATE users SET is_authority_admin=true, role='CUSTOMER', updated_at=now() WHERE role='ADMIN';
CREATE TABLE IF NOT EXISTS auth_tokens (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, token_hash TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('VERIFY_EMAIL','RESET_PASSWORD','REFRESH')), expires_at TIMESTAMPTZ NOT NULL, consumed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS auth_tokens_lookup_idx ON auth_tokens(token_hash, type);
CREATE TABLE IF NOT EXISTS addresses (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, label TEXT NOT NULL, recipient_name TEXT NOT NULL, phone TEXT NOT NULL, line1 TEXT NOT NULL, line2 TEXT, city TEXT NOT NULL, state TEXT, postal_code TEXT NOT NULL, country TEXT NOT NULL DEFAULT 'Malaysia', is_default BOOLEAN NOT NULL DEFAULT false, latitude DOUBLE PRECISION, longitude DOUBLE PRECISION, created_at TIMESTAMPTZ NOT NULL DEFAULT now()); ALTER TABLE addresses ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION; ALTER TABLE addresses ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION; DO $$ BEGIN ALTER TABLE addresses ADD CONSTRAINT addresses_latitude_check CHECK (latitude IS NULL OR latitude BETWEEN -90 AND 90); EXCEPTION WHEN duplicate_object THEN NULL; END $$; DO $$ BEGIN ALTER TABLE addresses ADD CONSTRAINT addresses_longitude_check CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180); EXCEPTION WHEN duplicate_object THEN NULL; END $$; CREATE UNIQUE INDEX IF NOT EXISTS one_default_address ON addresses(user_id) WHERE is_default;
CREATE TABLE IF NOT EXISTS favorites (user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, restaurant_id UUID NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(user_id, restaurant_id));
CREATE TABLE IF NOT EXISTS orders (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES users(id), status order_status NOT NULL DEFAULT 'PENDING', total_cents INT NOT NULL CHECK(total_cents >= 0), created_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS orders_user_created_idx ON orders(user_id, created_at DESC);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'CASH';
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='orders_payment_method_check') THEN ALTER TABLE orders ADD CONSTRAINT orders_payment_method_check CHECK (payment_method IN ('CASH','STRIPE')); END IF; END $$;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'NOT_REQUIRED';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS stripe_checkout_session_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS stripe_payment_intent_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;
UPDATE orders SET payment_status='PAID', paid_at=COALESCE(paid_at, created_at) WHERE payment_method='STRIPE' AND payment_status='NOT_REQUIRED';
-- Card refunds: REFUND_PENDING is set in the same transaction that cancels a paid order,
-- and REFUNDED once Stripe accepts the refund. Recreated so older databases gain the new states.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS stripe_refund_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_payment_status_check CHECK (payment_status IN ('UNPAID','PAID','NOT_REQUIRED','REFUND_PENDING','REFUNDED'));
CREATE UNIQUE INDEX IF NOT EXISTS orders_stripe_checkout_session_idx ON orders(stripe_checkout_session_id) WHERE stripe_checkout_session_id IS NOT NULL;
-- A delivered order may receive one restaurant review and one rider review. The
-- recipient is kept on the review row so historical ratings remain attributable
-- even when an order is later archived.
CREATE TABLE IF NOT EXISTS reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  restaurant_id UUID,
  rider_user_id UUID REFERENCES users(id),
  order_id UUID NOT NULL REFERENCES orders(id),
  target_type TEXT NOT NULL DEFAULT 'RESTAURANT' CONSTRAINT reviews_target_type_check CHECK(target_type IN ('RESTAURANT','RIDER')),
  rating SMALLINT NOT NULL CHECK(rating BETWEEN 1 AND 5),
  comment TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT reviews_recipient_check CHECK(
    (target_type='RESTAURANT' AND restaurant_id IS NOT NULL AND rider_user_id IS NULL)
    OR (target_type='RIDER' AND rider_user_id IS NOT NULL AND restaurant_id IS NULL)
  ),
  UNIQUE(user_id, order_id, restaurant_id)
);
-- Migrate the original restaurant-only review table without losing review history.
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS rider_user_id UUID REFERENCES users(id);
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS target_type TEXT;
UPDATE reviews SET target_type='RESTAURANT' WHERE target_type IS NULL;
ALTER TABLE reviews ALTER COLUMN target_type SET DEFAULT 'RESTAURANT';
ALTER TABLE reviews ALTER COLUMN target_type SET NOT NULL;
ALTER TABLE reviews ALTER COLUMN restaurant_id DROP NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='reviews_target_type_check') THEN
    ALTER TABLE reviews ADD CONSTRAINT reviews_target_type_check CHECK(target_type IN ('RESTAURANT','RIDER'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='reviews_recipient_check') THEN
    ALTER TABLE reviews ADD CONSTRAINT reviews_recipient_check CHECK(
      (target_type='RESTAURANT' AND restaurant_id IS NOT NULL AND rider_user_id IS NULL)
      OR (target_type='RIDER' AND rider_user_id IS NOT NULL AND restaurant_id IS NULL)
    );
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS reviews_user_order_rider_idx
  ON reviews(user_id, order_id, rider_user_id) WHERE rider_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS reviews_order_user_target_idx
  ON reviews(order_id, user_id, target_type);
-- Supports the latest public restaurant feedback feed without scanning rider reviews.
CREATE INDEX IF NOT EXISTS reviews_restaurant_public_idx
  ON reviews(restaurant_id, created_at DESC) WHERE target_type='RESTAURANT';
CREATE TABLE IF NOT EXISTS loyalty_ledger (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, points INT NOT NULL, reason TEXT NOT NULL, order_id UUID REFERENCES orders(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS restaurants (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT NOT NULL, cuisine TEXT NOT NULL, city TEXT NOT NULL DEFAULT 'Kuala Lumpur', created_at TIMESTAMPTZ NOT NULL DEFAULT now());
DO $$ BEGIN CREATE TYPE restaurant_status AS ENUM ('OPEN','BUSY','CLOSED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS owner_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION CHECK(latitude BETWEEN -90 AND 90);
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION CHECK(longitude BETWEEN -180 AND 180);
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS logo_url TEXT;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS banner_url TEXT;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS business_hours JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS cuisine_categories TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS delivery_radius_km NUMERIC(5,2) NOT NULL DEFAULT 5;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS minimum_order_cents INT NOT NULL DEFAULT 0 CHECK(minimum_order_cents >= 0);
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS status restaurant_status NOT NULL DEFAULT 'CLOSED';
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
-- When the current owner took over the restaurant. Owners only see customer details for
-- orders placed from that point, so claiming an existing listing reveals no past customers.
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS owner_assigned_at TIMESTAMPTZ;
UPDATE restaurants SET owner_assigned_at=created_at WHERE owner_user_id IS NOT NULL AND owner_assigned_at IS NULL;
-- One owner may operate more than one restaurant. Ownership is scoped per restaurant
-- and every owner route verifies the selected restaurant belongs to the signed-in user.
DROP INDEX IF EXISTS restaurants_owner_user_idx;
CREATE INDEX IF NOT EXISTS restaurants_owner_user_idx ON restaurants(owner_user_id) WHERE owner_user_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS menu_categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  display_order INT NOT NULL DEFAULT 0,
  is_available BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(restaurant_id, name)
);
CREATE INDEX IF NOT EXISTS menu_categories_restaurant_sort_idx ON menu_categories(restaurant_id, display_order, created_at);
CREATE TABLE IF NOT EXISTS menu_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  category_id UUID NOT NULL REFERENCES menu_categories(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  description TEXT,
  image_url TEXT,
  base_price_cents INT NOT NULL CHECK(base_price_cents >= 0),
  preparation_time_minutes SMALLINT NOT NULL CHECK(preparation_time_minutes BETWEEN 1 AND 240),
  is_available BOOLEAN NOT NULL DEFAULT true,
  display_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(restaurant_id, category_id, name)
);
CREATE INDEX IF NOT EXISTS menu_items_restaurant_sort_idx ON menu_items(restaurant_id, category_id, display_order, created_at);
-- Last time this item's offer was broadcast to customers; enforces the promotion cooldown.
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS promotion_notified_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS menu_item_variations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  menu_item_id UUID NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  min_selections SMALLINT NOT NULL DEFAULT 0 CHECK(min_selections >= 0),
  max_selections SMALLINT NOT NULL DEFAULT 1 CHECK(max_selections >= min_selections),
  is_required BOOLEAN NOT NULL DEFAULT false,
  display_order INT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS menu_item_variation_options (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  variation_id UUID NOT NULL REFERENCES menu_item_variations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  price_delta_cents INT NOT NULL DEFAULT 0,
  is_available BOOLEAN NOT NULL DEFAULT true,
  display_order INT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS menu_item_add_on_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  menu_item_id UUID NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  min_selections SMALLINT NOT NULL DEFAULT 0 CHECK(min_selections >= 0),
  max_selections SMALLINT NOT NULL DEFAULT 1 CHECK(max_selections >= min_selections),
  is_required BOOLEAN NOT NULL DEFAULT false,
  display_order INT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS menu_item_add_ons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  add_on_group_id UUID NOT NULL REFERENCES menu_item_add_on_groups(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  price_cents INT NOT NULL DEFAULT 0 CHECK(price_cents >= 0),
  is_available BOOLEAN NOT NULL DEFAULT true,
  display_order INT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS menu_item_discounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  menu_item_id UUID NOT NULL UNIQUE REFERENCES menu_items(id) ON DELETE CASCADE,
  discount_type TEXT NOT NULL CHECK(discount_type IN ('PERCENTAGE','FIXED_AMOUNT')),
  value INT NOT NULL CHECK(value > 0),
  starts_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ends_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT true,
  CHECK(ends_at IS NULL OR ends_at > starts_at)
);
CREATE TABLE IF NOT EXISTS order_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  menu_item_id UUID REFERENCES menu_items(id) ON DELETE SET NULL,
  item_name TEXT NOT NULL,
  unit_price_cents INT NOT NULL CHECK(unit_price_cents >= 0),
  quantity SMALLINT NOT NULL CHECK(quantity BETWEEN 1 AND 50),
  selections JSONB NOT NULL DEFAULT '[]'::jsonb,
  line_total_cents INT NOT NULL CHECK(line_total_cents >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_items_order_idx ON order_items(order_id);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS restaurant_id UUID REFERENCES restaurants(id);
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='orders_restaurant_id_fkey') THEN ALTER TABLE orders ADD CONSTRAINT orders_restaurant_id_fkey FOREIGN KEY (restaurant_id) REFERENCES restaurants(id); END IF; END $$;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS rider_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS subtotal_cents INT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_cents INT NOT NULL DEFAULT 0 CHECK(discount_cents >= 0);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS coupon_code TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_address JSONB;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS orders_restaurant_status_idx ON orders(restaurant_id, status, created_at DESC);
-- Owner analytics and order lists filter one restaurant by time, including the claim cutoff.
CREATE INDEX IF NOT EXISTS orders_restaurant_created_idx ON orders(restaurant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_rider_status_idx ON orders(rider_user_id, status, created_at DESC);
-- Keeps the global dispatch queue fast as the number of delivered orders grows.
CREATE INDEX IF NOT EXISTS orders_dispatch_ready_idx ON orders(updated_at ASC)
  WHERE status='READY' AND rider_user_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_created_at_idx ON orders(created_at DESC);
-- Lets the periodic job find card refunds that still need to be sent to Stripe.
CREATE INDEX IF NOT EXISTS orders_refund_pending_idx ON orders(updated_at) WHERE payment_status='REFUND_PENDING';
-- Rider operations. These records deliberately keep operational status separate from
-- authentication so an administrator can suspend or verify a rider without changing
-- their account role.
CREATE TABLE IF NOT EXISTS rider_profiles (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  verification_status TEXT NOT NULL DEFAULT 'DRAFT' CHECK(verification_status IN ('DRAFT','PENDING','APPROVED','REJECTED','SUSPENDED')),
  availability_status TEXT NOT NULL DEFAULT 'OFFLINE' CHECK(availability_status IN ('OFFLINE','ONLINE','ON_DELIVERY')),
  emergency_contact_name TEXT,
  emergency_contact_phone TEXT,
  current_latitude DOUBLE PRECISION CHECK(current_latitude BETWEEN -90 AND 90),
  current_longitude DOUBLE PRECISION CHECK(current_longitude BETWEEN -180 AND 180),
  current_location_accuracy_meters NUMERIC(8,2) CHECK(current_location_accuracy_meters IS NULL OR current_location_accuracy_meters >= 0),
  current_location_at TIMESTAMPTZ,
  verification_submitted_at TIMESTAMPTZ,
  verified_at TIMESTAMPTZ,
  verified_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  verification_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Backfill riders created before the operations profile was introduced.
INSERT INTO rider_profiles(user_id)
SELECT id FROM users WHERE role='RIDER'
ON CONFLICT (user_id) DO NOTHING;
CREATE INDEX IF NOT EXISTS rider_profiles_availability_idx ON rider_profiles(verification_status, availability_status);

CREATE TABLE IF NOT EXISTS rider_vehicles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  vehicle_type TEXT NOT NULL CHECK(vehicle_type IN ('SCOOTER','MOTORCYCLE')),
  plate_number TEXT,
  make TEXT,
  model TEXT,
  colour TEXT,
  capacity_kg NUMERIC(8,2) CHECK(capacity_kg IS NULL OR capacity_kg > 0),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS rider_vehicles_one_active_idx ON rider_vehicles(rider_user_id) WHERE is_active;
CREATE UNIQUE INDEX IF NOT EXISTS rider_vehicles_plate_idx ON rider_vehicles(UPPER(plate_number)) WHERE plate_number IS NOT NULL;
-- Keep legacy vehicle rows readable while preventing them from remaining active.
UPDATE rider_profiles
SET verification_status='DRAFT', availability_status='OFFLINE', verification_submitted_at=NULL,
    verified_at=NULL, verified_by_user_id=NULL,
    verification_note='A scooter or motorcycle is required. Please update your vehicle details and submit verification again.', updated_at=now()
WHERE user_id IN (SELECT rider_user_id FROM rider_vehicles WHERE vehicle_type NOT IN ('SCOOTER','MOTORCYCLE') AND is_active);
UPDATE rider_vehicles SET is_active=false WHERE vehicle_type NOT IN ('SCOOTER','MOTORCYCLE') AND is_active;
ALTER TABLE rider_vehicles DROP CONSTRAINT IF EXISTS rider_vehicles_vehicle_type_check;
ALTER TABLE rider_vehicles ADD CONSTRAINT rider_vehicles_vehicle_type_check
  CHECK(vehicle_type IN ('SCOOTER','MOTORCYCLE','BICYCLE','CAR','VAN'));

CREATE TABLE IF NOT EXISTS rider_verification_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_type TEXT NOT NULL CHECK(document_type IN ('NATIONAL_ID','DRIVING_LICENSE','VEHICLE_REGISTRATION','INSURANCE')),
  document_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','APPROVED','REJECTED')),
  reviewed_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  expires_at DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(rider_user_id, document_type)
);
CREATE INDEX IF NOT EXISTS rider_verification_documents_review_idx ON rider_verification_documents(status, created_at);

CREATE TABLE IF NOT EXISTS rider_location_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  latitude DOUBLE PRECISION NOT NULL CHECK(latitude BETWEEN -90 AND 90),
  longitude DOUBLE PRECISION NOT NULL CHECK(longitude BETWEEN -180 AND 180),
  accuracy_meters NUMERIC(8,2) CHECK(accuracy_meters IS NULL OR accuracy_meters >= 0),
  heading_degrees NUMERIC(6,2) CHECK(heading_degrees IS NULL OR heading_degrees BETWEEN 0 AND 360),
  speed_mps NUMERIC(8,3) CHECK(speed_mps IS NULL OR speed_mps >= 0),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rider_location_history_rider_time_idx ON rider_location_history(rider_user_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS delivery_proofs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  rider_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  proof_url TEXT NOT NULL,
  recipient_name TEXT,
  note TEXT,
  latitude DOUBLE PRECISION CHECK(latitude BETWEEN -90 AND 90),
  longitude DOUBLE PRECISION CHECK(longitude BETWEEN -180 AND 180),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delivery_proofs_rider_time_idx ON delivery_proofs(rider_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS rider_earnings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL UNIQUE REFERENCES orders(id) ON DELETE RESTRICT,
  rider_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  base_cents INT NOT NULL CHECK(base_cents >= 0),
  variable_cents INT NOT NULL CHECK(variable_cents >= 0),
  gross_cents INT NOT NULL CHECK(gross_cents >= 0),
  payout_status TEXT NOT NULL DEFAULT 'PENDING' CHECK(payout_status IN ('PENDING','APPROVED','PAID','VOID')),
  earned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK(gross_cents = base_cents + variable_cents)
);
-- A singleton policy is deliberately kept in the database rather than only in
-- process environment variables. This makes the authority-configured amount
-- durable across deployments, while the API supplies the initial value from
-- the legacy environment variables when the row is first needed.
CREATE TABLE IF NOT EXISTS rider_payout_policy (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK(singleton),
  base_cents INT NOT NULL CHECK(base_cents >= 0 AND base_cents <= 1000000),
  percentage NUMERIC(5,2) NOT NULL CHECK(percentage >= 0 AND percentage <= 100),
  updated_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Keep payout processing auditable. No bank transfer is initiated by these
-- fields; they record the operations settlement decision and reference.
ALTER TABLE rider_earnings ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE rider_earnings ADD COLUMN IF NOT EXISTS approved_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE rider_earnings ADD COLUMN IF NOT EXISTS paid_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE rider_earnings ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ;
ALTER TABLE rider_earnings ADD COLUMN IF NOT EXISTS voided_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE rider_earnings ADD COLUMN IF NOT EXISTS payout_reference TEXT;
ALTER TABLE rider_earnings ADD COLUMN IF NOT EXISTS payout_note TEXT;
ALTER TABLE rider_earnings ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
-- Backfill timestamps for installations that already recorded an approved or
-- paid earning before settlement auditing was introduced.
UPDATE rider_earnings SET approved_at=COALESCE(approved_at, earned_at)
WHERE payout_status IN ('APPROVED','PAID') AND approved_at IS NULL;
UPDATE rider_earnings SET paid_at=COALESCE(paid_at, earned_at)
WHERE payout_status='PAID' AND paid_at IS NULL;
CREATE INDEX IF NOT EXISTS rider_earnings_rider_time_idx ON rider_earnings(rider_user_id, earned_at DESC);
CREATE INDEX IF NOT EXISTS rider_earnings_payout_idx ON rider_earnings(payout_status, earned_at);

CREATE TABLE IF NOT EXISTS coupons (
  code CITEXT PRIMARY KEY,
  restaurant_id UUID REFERENCES restaurants(id) ON DELETE CASCADE,
  discount_type TEXT NOT NULL CHECK(discount_type IN ('PERCENTAGE','FIXED_AMOUNT')),
  value INT NOT NULL CHECK(value > 0),
  min_order_cents INT NOT NULL DEFAULT 0 CHECK(min_order_cents >= 0),
  starts_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ends_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT true,
  description TEXT NOT NULL,
  CHECK((discount_type <> 'PERCENTAGE' OR value <= 100) AND (ends_at IS NULL OR ends_at > starts_at))
);
CREATE TABLE IF NOT EXISTS loyalty_reward_coupons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code CITEXT NOT NULL UNIQUE,
  threshold_points INT NOT NULL CHECK(threshold_points > 0 AND threshold_points % 60 = 0),
  value_cents INT NOT NULL DEFAULT 200 CHECK(value_cents = 200),
  redeemed_order_id UUID UNIQUE REFERENCES orders(id),
  redeemed_at TIMESTAMPTZ,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(user_id, threshold_points),
  CHECK((redeemed_order_id IS NULL) = (redeemed_at IS NULL))
);
CREATE INDEX IF NOT EXISTS loyalty_reward_coupons_available_idx ON loyalty_reward_coupons(user_id, threshold_points) WHERE redeemed_at IS NULL;
INSERT INTO loyalty_reward_coupons(user_id, code, threshold_points, value_cents)
SELECT u.id,
       'LOYALTY-' || UPPER(MD5(u.id::text || ':' || milestone.threshold_points::text)),
       milestone.threshold_points,
       200
FROM users u
CROSS JOIN LATERAL generate_series(60, (u.loyalty_points / 60) * 60, 60) AS milestone(threshold_points)
ON CONFLICT (user_id, threshold_points) DO NOTHING;
CREATE TABLE IF NOT EXISTS order_status_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status order_status NOT NULL,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_status_events_order_idx ON order_status_events(order_id, created_at);
CREATE INDEX IF NOT EXISTS order_status_events_status_time_idx ON order_status_events(order_id, status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_ledger_delivered_order_idx ON loyalty_ledger(order_id) WHERE reason='ORDER_DELIVERED';
CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email_enabled BOOLEAN NOT NULL DEFAULT true,
  sms_enabled BOOLEAN NOT NULL DEFAULT false,
  push_enabled BOOLEAN NOT NULL DEFAULT true,
  realtime_enabled BOOLEAN NOT NULL DEFAULT true,
  order_updates_enabled BOOLEAN NOT NULL DEFAULT true,
  promotions_enabled BOOLEAN NOT NULL DEFAULT true,
  operational_alerts_enabled BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK(type IN ('ORDER_PLACED','ORDER_ACCEPTED','RIDER_ASSIGNED','DELIVERED','ORDER_CANCELLED','PROMOTION')),
  category TEXT NOT NULL CHECK(category IN ('ORDER_UPDATE','PROMOTION','OPERATIONAL')),
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_user_created_idx ON notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS notifications_user_unread_idx ON notifications(user_id, read_at) WHERE read_at IS NULL;
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check CHECK(type IN ('ORDER_PLACED','ORDER_ACCEPTED','RIDER_ASSIGNED','DELIVERED','ORDER_CANCELLED','PROMOTION'));
-- Customer support is kept independently from notifications so cases are
-- durable, assignable, auditable and always linked to the affected order.
CREATE TABLE IF NOT EXISTS support_tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK(status IN ('OPEN','IN_PROGRESS','RESOLVED','CLOSED')),
  priority TEXT NOT NULL DEFAULT 'NORMAL' CHECK(priority IN ('LOW','NORMAL','HIGH','URGENT')),
  subject TEXT NOT NULL CHECK(char_length(subject) BETWEEN 3 AND 160),
  assigned_authority_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  last_customer_message_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_staff_message_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  resolved_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS support_tickets_customer_time_idx ON support_tickets(customer_user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS support_tickets_queue_idx ON support_tickets(status, priority, updated_at ASC);
CREATE INDEX IF NOT EXISTS support_tickets_order_idx ON support_tickets(order_id) WHERE order_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS support_ticket_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id UUID NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  author_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  body TEXT NOT NULL CHECK(char_length(body) BETWEEN 1 AND 4000),
  is_internal BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS support_ticket_messages_ticket_time_idx ON support_ticket_messages(ticket_id, created_at);
CREATE TABLE IF NOT EXISTS notification_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id UUID NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK(channel IN ('EMAIL','SMS','PUSH','REALTIME')),
  status TEXT NOT NULL CHECK(status IN ('QUEUED','SENT','DELIVERED','FAILED','SKIPPED')),
  provider_message_id TEXT,
  error_message TEXT,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(notification_id, channel)
);
CREATE INDEX IF NOT EXISTS notification_deliveries_status_idx ON notification_deliveries(status, created_at);
INSERT INTO restaurants(id, name, cuisine, city) VALUES
  ('11111111-1111-4111-8111-111111111111','Mahbub Bistro','Malaysian','Kuala Lumpur'),
  ('22222222-2222-4222-8222-222222222222','Nasi Kandar Corner','Mamak','Penang'),
  ('33333333-3333-4333-8333-333333333333','Dragon Wok','Chinese','Kuala Lumpur'),
  ('44444444-4444-4444-8444-444444444444','Spice Route','Indian','Petaling Jaya'),
  ('55555555-5555-4555-8555-555555555555','Sakura Sushi House','Japanese','Kuala Lumpur'),
  ('66666666-6666-4666-8666-666666666666','Bella Napoli','Italian','Kuala Lumpur')
ON CONFLICT (id) DO NOTHING;
UPDATE restaurants
SET status='OPEN',
    minimum_order_cents = CASE id
      WHEN '11111111-1111-4111-8111-111111111111' THEN 800
      WHEN '22222222-2222-4222-8222-222222222222' THEN 1200
      WHEN '33333333-3333-4333-8333-333333333333' THEN 1500
      WHEN '44444444-4444-4444-8444-444444444444' THEN 2000
      WHEN '55555555-5555-4555-8555-555555555555' THEN 2500
      WHEN '66666666-6666-4666-8666-666666666666' THEN 1800
    END,
    cuisine_categories = CASE id
      WHEN '11111111-1111-4111-8111-111111111111' THEN ARRAY['Malaysian', 'Halal', 'Rice bowls']::TEXT[]
      WHEN '22222222-2222-4222-8222-222222222222' THEN ARRAY['Mamak', 'Malaysian', 'Indian']::TEXT[]
      WHEN '33333333-3333-4333-8333-333333333333' THEN ARRAY['Chinese', 'Noodles', 'Wok']::TEXT[]
      WHEN '44444444-4444-4444-8444-444444444444' THEN ARRAY['Indian', 'Curry', 'Tandoor']::TEXT[]
      WHEN '55555555-5555-4555-8555-555555555555' THEN ARRAY['Japanese', 'Sushi', 'Healthy']::TEXT[]
      WHEN '66666666-6666-4666-8666-666666666666' THEN ARRAY['Italian', 'Pizza', 'Pasta']::TEXT[]
    END,
    business_hours = CASE id
      WHEN '11111111-1111-4111-8111-111111111111' THEN '{"Monday":{"open":"09:00","close":"22:00"},"Tuesday":{"open":"09:00","close":"22:00"},"Wednesday":{"open":"09:00","close":"22:00"},"Thursday":{"open":"09:00","close":"22:00"},"Friday":{"open":"09:00","close":"23:00"},"Saturday":{"open":"10:00","close":"23:00"},"Sunday":{"open":"10:00","close":"21:00"}}'::JSONB
      WHEN '22222222-2222-4222-8222-222222222222' THEN '{"Monday":{"open":"11:00","close":"23:00"},"Tuesday":{"open":"11:00","close":"23:00"},"Wednesday":{"open":"11:00","close":"23:00"},"Thursday":{"open":"11:00","close":"23:00"},"Friday":{"open":"11:00","close":"00:00"},"Saturday":{"open":"11:00","close":"00:00"},"Sunday":{"open":"11:00","close":"23:00"}}'::JSONB
      WHEN '33333333-3333-4333-8333-333333333333' THEN '{"Monday":{"open":"10:30","close":"21:30"},"Tuesday":{"open":"10:30","close":"21:30"},"Wednesday":{"open":"10:30","close":"21:30"},"Thursday":{"open":"10:30","close":"21:30"},"Friday":{"open":"10:30","close":"22:00"},"Saturday":{"open":"11:00","close":"22:00"},"Sunday":{"open":"11:00","close":"21:00"}}'::JSONB
      WHEN '44444444-4444-4444-8444-444444444444' THEN '{"Monday":{"open":"11:00","close":"22:00"},"Tuesday":{"open":"11:00","close":"22:00"},"Wednesday":{"open":"11:00","close":"22:00"},"Thursday":{"open":"11:00","close":"22:00"},"Friday":{"open":"11:00","close":"23:00"},"Saturday":{"open":"11:00","close":"23:00"},"Sunday":{"open":"12:00","close":"21:00"}}'::JSONB
      WHEN '55555555-5555-4555-8555-555555555555' THEN '{"Monday":{"open":"12:00","close":"21:30"},"Tuesday":{"open":"12:00","close":"21:30"},"Wednesday":{"open":"12:00","close":"21:30"},"Thursday":{"open":"12:00","close":"21:30"},"Friday":{"open":"12:00","close":"22:30"},"Saturday":{"open":"12:00","close":"22:30"},"Sunday":{"open":"12:00","close":"21:00"}}'::JSONB
      WHEN '66666666-6666-4666-8666-666666666666' THEN '{"Monday":{"open":"11:30","close":"22:00"},"Tuesday":{"open":"11:30","close":"22:00"},"Wednesday":{"open":"11:30","close":"22:00"},"Thursday":{"open":"11:30","close":"22:00"},"Friday":{"open":"11:30","close":"23:00"},"Saturday":{"open":"11:30","close":"23:00"},"Sunday":{"open":"11:30","close":"21:30"}}'::JSONB
    END,
    delivery_radius_km=8
WHERE owner_user_id IS NULL AND id IN (
  '11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444','55555555-5555-4555-8555-555555555555','66666666-6666-4666-8666-666666666666'
);
INSERT INTO coupons(code, restaurant_id, discount_type, value, min_order_cents, description) VALUES
  ('WELCOME10',NULL,'PERCENTAGE',10,2500,'10% off orders of RM 25 or more'),
  ('DELIVERY5',NULL,'FIXED_AMOUNT',500,3000,'RM 5 off orders of RM 30 or more'),
  ('MAHBUB10','11111111-1111-4111-8111-111111111111','PERCENTAGE',10,1800,'10% off Mahbub Bistro orders of RM 18 or more')
ON CONFLICT (code) DO NOTHING;
INSERT INTO menu_categories(id, restaurant_id, name, description, display_order) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000001','11111111-1111-4111-8111-111111111111','Mahbub favourites','Signature Malaysian comfort food',1),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000002','22222222-2222-4222-8222-222222222222','Nasi kandar plates','Freshly prepared rice plates',1),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000003','33333333-3333-4333-8333-333333333333','Wok classics','Made to order from the wok',1),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000004','44444444-4444-4444-8444-444444444444','Indian kitchen','Fragrant curries and tandoor dishes',1),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000005','55555555-5555-4555-8555-555555555555','Sushi & rolls','Freshly rolled Japanese favourites',1),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000006','66666666-6666-4666-8666-666666666666','Pizza & pasta','Classic Italian comfort food',1),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000007','11111111-1111-4111-8111-111111111111','Rice & noodles','Comforting Malaysian rice and wok dishes',2),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000008','11111111-1111-4111-8111-111111111111','Drinks','Freshly made coolers and Malaysian favourites',3),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000009','11111111-1111-4111-8111-111111111111','Desserts','Sweet finishes for every meal',4),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000010','22222222-2222-4222-8222-222222222222','Roti & snacks','Mamak favourites for a quick bite',2),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000011','22222222-2222-4222-8222-222222222222','Drinks','Classic mamak drinks and coolers',3),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000012','22222222-2222-4222-8222-222222222222','Kuih & desserts','Traditional Malaysian sweet treats',4),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000013','33333333-3333-4333-8333-333333333333','Dim sum & sides','Small plates made for sharing',2),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000014','33333333-3333-4333-8333-333333333333','Drinks','Tea, fruit coolers, and soy drinks',3),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000015','33333333-3333-4333-8333-333333333333','Sweet treats','Light desserts to finish your meal',4),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000016','44444444-4444-4444-8444-444444444444','Tandoor & breads','Fire-grilled favourites and oven-baked breads',2),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000017','44444444-4444-4444-8444-444444444444','Drinks','Spiced and refreshing Indian beverages',3),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000018','44444444-4444-4444-8444-444444444444','Desserts','Traditional Indian sweets',4),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000019','55555555-5555-4555-8555-555555555555','Bowls & sides','Japanese rice bowls and small plates',2),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000020','55555555-5555-4555-8555-555555555555','Drinks','Japanese teas and bright refreshers',3),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000021','55555555-5555-4555-8555-555555555555','Desserts','Japanese-inspired sweet treats',4),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000022','66666666-6666-4666-8666-666666666666','Starters & salads','Italian small plates to share',2),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000023','66666666-6666-4666-8666-666666666666','Drinks','Italian-inspired coffee and coolers',3),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000024','66666666-6666-4666-8666-666666666666','Dolci','Classic Italian desserts',4)
ON CONFLICT (id) DO NOTHING;
INSERT INTO menu_items(id, restaurant_id, category_id, name, description, base_price_cents, preparation_time_minutes, display_order) VALUES
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000001','11111111-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-000000000001','Chicken cheese burger','Chargrilled chicken, cheddar, lettuce and house sauce',1890,18,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000002','11111111-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-000000000001','Nasi lemak ayam berempah','Coconut rice, spiced fried chicken, sambal and condiments',1690,16,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000003','22222222-2222-4222-8222-222222222222','aaaaaaaa-aaaa-4aaa-8aaa-000000000002','Nasi kandar ayam bawang','Steamed rice with onion chicken curry and mixed gravies',1490,14,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000004','22222222-2222-4222-8222-222222222222','aaaaaaaa-aaaa-4aaa-8aaa-000000000002','Beef rendang rice','Slow-braised rendang with rice and acar',1780,16,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000005','33333333-3333-4333-8333-333333333333','aaaaaaaa-aaaa-4aaa-8aaa-000000000003','Black pepper beef noodles','Wok-tossed noodles, beef and black pepper sauce',1980,15,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000006','33333333-3333-4333-8333-333333333333','aaaaaaaa-aaaa-4aaa-8aaa-000000000003','Sweet & sour chicken rice','Crispy chicken with peppers, pineapple and rice',1750,14,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000007','44444444-4444-4444-8444-444444444444','aaaaaaaa-aaaa-4aaa-8aaa-000000000004','Butter chicken with naan','Tandoor chicken in a creamy tomato curry',2050,18,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000008','44444444-4444-4444-8444-444444444444','aaaaaaaa-aaaa-4aaa-8aaa-000000000004','Vegetable biryani','Aromatic basmati rice, vegetables and raita',1550,17,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000009','55555555-5555-4555-8555-555555555555','aaaaaaaa-aaaa-4aaa-8aaa-000000000005','Salmon avocado roll','Eight pieces with salmon, avocado and sesame',2280,14,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000010','55555555-5555-4555-8555-555555555555','aaaaaaaa-aaaa-4aaa-8aaa-000000000005','Chicken katsu don','Crispy chicken, egg and rice bowl',1890,16,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000011','66666666-6666-4666-8666-666666666666','aaaaaaaa-aaaa-4aaa-8aaa-000000000006','Margherita pizza','Tomato, mozzarella, basil and olive oil',2200,18,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000012','66666666-6666-4666-8666-666666666666','aaaaaaaa-aaaa-4aaa-8aaa-000000000006','Spaghetti bolognese','Slow-cooked beef ragu and parmesan',1980,17,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000013','11111111-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-000000000007','Beef rendang rice','Slow-braised beef rendang with fragrant rice and acar',1990,18,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000014','11111111-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-000000000007','Char kuey teow','Wok-charred flat noodles with prawns, egg, and chives',1590,14,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000015','11111111-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-000000000008','Teh tarik','Pulled milk tea served hot or iced',450,4,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000016','11111111-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-000000000008','Iced lemon tea','Fresh black tea with lemon and mint',500,4,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000017','11111111-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-000000000008','Watermelon juice','Freshly blended watermelon juice',650,5,3),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000018','11111111-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-000000000009','Cendol gula melaka','Pandan jelly, coconut milk, and palm sugar',790,6,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000019','11111111-1111-4111-8111-111111111111','aaaaaaaa-aaaa-4aaa-8aaa-000000000009','Banana fritters','Crisp pisang goreng with coconut caramel',650,8,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000020','22222222-2222-4222-8222-222222222222','aaaaaaaa-aaaa-4aaa-8aaa-000000000010','Roti canai','Flaky griddled flatbread with dhal curry',350,8,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000021','22222222-2222-4222-8222-222222222222','aaaaaaaa-aaaa-4aaa-8aaa-000000000010','Ayam percik','Charcoal-grilled chicken in a creamy spiced sauce',1290,16,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000022','22222222-2222-4222-8222-222222222222','aaaaaaaa-aaaa-4aaa-8aaa-000000000011','Teh o ais limau','Iced black tea with calamansi',400,4,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000023','22222222-2222-4222-8222-222222222222','aaaaaaaa-aaaa-4aaa-8aaa-000000000011','Iced kopi tarik','Pulled iced coffee with condensed milk',550,4,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000024','22222222-2222-4222-8222-222222222222','aaaaaaaa-aaaa-4aaa-8aaa-000000000011','Fresh lime soda','Bright lime, soda water, and a pinch of salt',550,4,3),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000025','22222222-2222-4222-8222-222222222222','aaaaaaaa-aaaa-4aaa-8aaa-000000000012','Kuih seri muka','Coconut custard over pandan sticky rice',450,5,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000026','22222222-2222-4222-8222-222222222222','aaaaaaaa-aaaa-4aaa-8aaa-000000000012','Ais kacang','Shaved ice with red beans, corn, and syrup',750,6,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000027','33333333-3333-4333-8333-333333333333','aaaaaaaa-aaaa-4aaa-8aaa-000000000013','Prawn har gow','Steamed crystal dumplings filled with prawns',1350,12,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000028','33333333-3333-4333-8333-333333333333','aaaaaaaa-aaaa-4aaa-8aaa-000000000013','Crispy spring rolls','Vegetable rolls with sweet chilli dip',850,10,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000029','33333333-3333-4333-8333-333333333333','aaaaaaaa-aaaa-4aaa-8aaa-000000000014','Chrysanthemum tea','Floral herbal tea served chilled',450,4,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000030','33333333-3333-4333-8333-333333333333','aaaaaaaa-aaaa-4aaa-8aaa-000000000014','Iced lychee tea','Jasmine tea, lychee, and citrus',550,4,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000031','33333333-3333-4333-8333-333333333333','aaaaaaaa-aaaa-4aaa-8aaa-000000000014','Soy milk','Silky house soy milk served chilled',400,3,3),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000032','33333333-3333-4333-8333-333333333333','aaaaaaaa-aaaa-4aaa-8aaa-000000000015','Sesame balls','Crisp sesame-coated rice balls with red bean filling',600,8,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000033','33333333-3333-4333-8333-333333333333','aaaaaaaa-aaaa-4aaa-8aaa-000000000015','Mango pudding','Chilled mango pudding with coconut cream',650,5,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000034','44444444-4444-4444-8444-444444444444','aaaaaaaa-aaaa-4aaa-8aaa-000000000016','Chicken tikka','Yoghurt-marinated chicken grilled in the tandoor',1690,16,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000035','44444444-4444-4444-8444-444444444444','aaaaaaaa-aaaa-4aaa-8aaa-000000000016','Garlic naan','Tandoor-baked naan brushed with garlic butter',450,8,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000036','44444444-4444-4444-8444-444444444444','aaaaaaaa-aaaa-4aaa-8aaa-000000000017','Mango lassi','Creamy mango yoghurt cooler',650,4,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000037','44444444-4444-4444-8444-444444444444','aaaaaaaa-aaaa-4aaa-8aaa-000000000017','Masala chai','Spiced black tea with milk',400,4,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000038','44444444-4444-4444-8444-444444444444','aaaaaaaa-aaaa-4aaa-8aaa-000000000017','Rose milk','Chilled rose syrup and milk',550,4,3),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000039','44444444-4444-4444-8444-444444444444','aaaaaaaa-aaaa-4aaa-8aaa-000000000018','Gulab jamun','Warm milk dumplings in cardamom syrup',600,8,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000040','44444444-4444-4444-8444-444444444444','aaaaaaaa-aaaa-4aaa-8aaa-000000000018','Pistachio kulfi','Creamy frozen milk dessert with pistachios',700,6,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000041','55555555-5555-4555-8555-555555555555','aaaaaaaa-aaaa-4aaa-8aaa-000000000019','Chicken gyoza','Pan-seared chicken dumplings with ponzu',950,10,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000042','55555555-5555-4555-8555-555555555555','aaaaaaaa-aaaa-4aaa-8aaa-000000000019','Spicy tuna poke bowl','Sushi rice, tuna, avocado, and sesame',2090,14,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000043','55555555-5555-4555-8555-555555555555','aaaaaaaa-aaaa-4aaa-8aaa-000000000020','Matcha latte','Creamy matcha with steamed milk',850,5,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000044','55555555-5555-4555-8555-555555555555','aaaaaaaa-aaaa-4aaa-8aaa-000000000020','Yuzu soda','Sparkling yuzu citrus refresher',750,4,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000045','55555555-5555-4555-8555-555555555555','aaaaaaaa-aaaa-4aaa-8aaa-000000000020','Iced green tea','Unsweetened Japanese green tea',500,3,3),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000046','55555555-5555-4555-8555-555555555555','aaaaaaaa-aaaa-4aaa-8aaa-000000000021','Mochi trio','Three soft mochi in seasonal flavours',900,5,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000047','55555555-5555-4555-8555-555555555555','aaaaaaaa-aaaa-4aaa-8aaa-000000000021','Matcha cheesecake','Silky baked cheesecake with matcha',1050,7,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000048','66666666-6666-4666-8666-666666666666','aaaaaaaa-aaaa-4aaa-8aaa-000000000022','Burrata caprese','Creamy burrata, tomatoes, basil, and olive oil',1690,9,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000049','66666666-6666-4666-8666-666666666666','aaaaaaaa-aaaa-4aaa-8aaa-000000000022','Truffle fries','Crisp fries with truffle oil and parmesan',1050,10,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000050','66666666-6666-4666-8666-666666666666','aaaaaaaa-aaaa-4aaa-8aaa-000000000023','Sparkling lemon soda','House lemon cordial with sparkling water',650,4,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000051','66666666-6666-4666-8666-666666666666','aaaaaaaa-aaaa-4aaa-8aaa-000000000023','Italian iced latte','Double espresso shaken over milk and ice',850,5,2),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000052','66666666-6666-4666-8666-666666666666','aaaaaaaa-aaaa-4aaa-8aaa-000000000023','Peach iced tea','Black tea with ripe peach and citrus',650,4,3),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000053','66666666-6666-4666-8666-666666666666','aaaaaaaa-aaaa-4aaa-8aaa-000000000024','Tiramisu','Espresso-soaked mascarpone and cocoa',1050,6,1),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000054','66666666-6666-4666-8666-666666666666','aaaaaaaa-aaaa-4aaa-8aaa-000000000024','Panna cotta','Vanilla cream with berry compote',900,6,2)
ON CONFLICT (id) DO NOTHING;
INSERT INTO menu_item_variations(id, menu_item_id, name, min_selections, max_selections, is_required, display_order) VALUES
  ('cccccccc-cccc-4ccc-8ccc-000000000001','bbbbbbbb-bbbb-4bbb-8bbb-000000000001','Choose your spice level',1,1,true,1),
  ('cccccccc-cccc-4ccc-8ccc-000000000002','bbbbbbbb-bbbb-4bbb-8bbb-000000000003','Choose your rice',1,1,true,1),
  ('cccccccc-cccc-4ccc-8ccc-000000000003','bbbbbbbb-bbbb-4bbb-8bbb-000000000009','Choose your wasabi',1,1,true,1)
ON CONFLICT (id) DO NOTHING;
INSERT INTO menu_item_variation_options(id, variation_id, name, price_delta_cents, display_order) VALUES
  ('dddddddd-dddd-4ddd-8ddd-000000000001','cccccccc-cccc-4ccc-8ccc-000000000001','Mild',0,1),
  ('dddddddd-dddd-4ddd-8ddd-000000000002','cccccccc-cccc-4ccc-8ccc-000000000001','Medium',0,2),
  ('dddddddd-dddd-4ddd-8ddd-000000000003','cccccccc-cccc-4ccc-8ccc-000000000001','Extra spicy',0,3),
  ('dddddddd-dddd-4ddd-8ddd-000000000004','cccccccc-cccc-4ccc-8ccc-000000000002','Steamed rice',0,1),
  ('dddddddd-dddd-4ddd-8ddd-000000000005','cccccccc-cccc-4ccc-8ccc-000000000002','Briyani rice',250,2),
  ('dddddddd-dddd-4ddd-8ddd-000000000006','cccccccc-cccc-4ccc-8ccc-000000000003','No wasabi',0,1),
  ('dddddddd-dddd-4ddd-8ddd-000000000007','cccccccc-cccc-4ccc-8ccc-000000000003','Regular wasabi',0,2)
ON CONFLICT (id) DO NOTHING;
INSERT INTO menu_item_add_on_groups(id, menu_item_id, name, min_selections, max_selections, display_order) VALUES
  ('eeeeeeee-eeee-4eee-8eee-000000000001','bbbbbbbb-bbbb-4bbb-8bbb-000000000001','Make it a meal',0,1,1),
  ('eeeeeeee-eeee-4eee-8eee-000000000002','bbbbbbbb-bbbb-4bbb-8bbb-000000000007','Extras',0,2,1)
ON CONFLICT (id) DO NOTHING;
INSERT INTO menu_item_add_ons(id, add_on_group_id, name, price_cents, display_order) VALUES
  ('ffffffff-ffff-4fff-8fff-000000000001','eeeeeeee-eeee-4eee-8eee-000000000001','Fries and iced lemon tea',600,1),
  ('ffffffff-ffff-4fff-8fff-000000000002','eeeeeeee-eeee-4eee-8eee-000000000002','Garlic naan',450,1),
  ('ffffffff-ffff-4fff-8fff-000000000003','eeeeeeee-eeee-4eee-8eee-000000000002','Mango lassi',550,2)
ON CONFLICT (id) DO NOTHING;
INSERT INTO menu_item_discounts(menu_item_id, discount_type, value, is_active) VALUES
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000009','PERCENTAGE',10,true)
ON CONFLICT (menu_item_id) DO NOTHING;

-- Each promotional coupon is once per customer unless a coupon sets a higher limit.
-- A null max_redemptions means there is no overall cap.
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS per_customer_limit INT NOT NULL DEFAULT 1;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS max_redemptions INT;
DO $$ BEGIN ALTER TABLE coupons ADD CONSTRAINT coupons_per_customer_limit_check CHECK (per_customer_limit >= 1); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE coupons ADD CONSTRAINT coupons_max_redemptions_check CHECK (max_redemptions IS NULL OR max_redemptions >= 1); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE IF NOT EXISTS coupon_redemptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  coupon_code CITEXT NOT NULL REFERENCES coupons(code) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id UUID NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  redeemed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS coupon_redemptions_code_user_idx ON coupon_redemptions(coupon_code, user_id);
INSERT INTO coupon_redemptions(coupon_code, user_id, order_id)
SELECT o.coupon_code, o.user_id, o.id
FROM orders o
JOIN coupons c ON c.code = o.coupon_code
WHERE o.status <> 'CANCELLED'
ON CONFLICT (order_id) DO NOTHING;

-- Existing accounts stay usable. Accounts created after this migration must verify their email.
CREATE TABLE IF NOT EXISTS schema_flags (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now());
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_flags WHERE name = 'grandfather_email_verified') THEN
    UPDATE users SET email_verified_at = COALESCE(email_verified_at, created_at) WHERE email_verified_at IS NULL;
    INSERT INTO schema_flags(name) VALUES ('grandfather_email_verified');
  END IF;
END $$;

ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS whatsapp_verification_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS whatsapp_verification_codes_user_idx ON whatsapp_verification_codes(user_id, created_at DESC);

-- Existing restaurants stay visible. New and newly claimed restaurants wait for approval.
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS listing_status TEXT NOT NULL DEFAULT 'APPROVED';
DO $$ BEGIN ALTER TABLE restaurants ADD CONSTRAINT restaurants_listing_status_check CHECK (listing_status IN ('PENDING','APPROVED','REJECTED')); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS restaurants_listing_status_idx ON restaurants(listing_status, name);
