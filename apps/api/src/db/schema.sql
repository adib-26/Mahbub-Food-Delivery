CREATE EXTENSION IF NOT EXISTS pgcrypto; CREATE EXTENSION IF NOT EXISTS citext;
DO $$ BEGIN CREATE TYPE user_role AS ENUM ('CUSTOMER','RESTAURANT','RIDER','ADMIN'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE order_status AS ENUM ('PENDING','CONFIRMED','PREPARING','READY','PICKED_UP','DELIVERED','CANCELLED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE TABLE IF NOT EXISTS users (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), email CITEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, full_name TEXT NOT NULL, phone TEXT, role user_role NOT NULL DEFAULT 'CUSTOMER', email_verified_at TIMESTAMPTZ, loyalty_points INT NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS auth_tokens (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, token_hash TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('VERIFY_EMAIL','RESET_PASSWORD','REFRESH')), expires_at TIMESTAMPTZ NOT NULL, consumed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS auth_tokens_lookup_idx ON auth_tokens(token_hash, type);
CREATE TABLE IF NOT EXISTS addresses (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, label TEXT NOT NULL, recipient_name TEXT NOT NULL, phone TEXT NOT NULL, line1 TEXT NOT NULL, line2 TEXT, city TEXT NOT NULL, state TEXT, postal_code TEXT NOT NULL, country TEXT NOT NULL DEFAULT 'Malaysia', is_default BOOLEAN NOT NULL DEFAULT false, latitude DOUBLE PRECISION, longitude DOUBLE PRECISION, created_at TIMESTAMPTZ NOT NULL DEFAULT now()); ALTER TABLE addresses ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION; ALTER TABLE addresses ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION; CREATE UNIQUE INDEX IF NOT EXISTS one_default_address ON addresses(user_id) WHERE is_default;
CREATE TABLE IF NOT EXISTS favorites (user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, restaurant_id UUID NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(user_id, restaurant_id));
CREATE TABLE IF NOT EXISTS orders (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES users(id), status order_status NOT NULL DEFAULT 'PENDING', total_cents INT NOT NULL CHECK(total_cents >= 0), created_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS orders_user_created_idx ON orders(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS payment_methods (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, provider TEXT NOT NULL, provider_payment_method_id TEXT NOT NULL, brand TEXT, last4 CHAR(4), exp_month SMALLINT, exp_year SMALLINT, is_default BOOLEAN NOT NULL DEFAULT false, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(provider, provider_payment_method_id)); CREATE UNIQUE INDEX IF NOT EXISTS one_default_payment_method ON payment_methods(user_id) WHERE is_default;
CREATE TABLE IF NOT EXISTS reviews (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES users(id), restaurant_id UUID NOT NULL, order_id UUID NOT NULL REFERENCES orders(id), rating SMALLINT NOT NULL CHECK(rating BETWEEN 1 AND 5), comment TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(user_id, order_id, restaurant_id));
CREATE TABLE IF NOT EXISTS loyalty_ledger (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, points INT NOT NULL, reason TEXT NOT NULL, order_id UUID REFERENCES orders(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS restaurants (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT NOT NULL, cuisine TEXT NOT NULL, city TEXT NOT NULL DEFAULT 'Kuala Lumpur', created_at TIMESTAMPTZ NOT NULL DEFAULT now());
DO $$ BEGIN CREATE TYPE restaurant_status AS ENUM ('OPEN','BUSY','CLOSED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS owner_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS logo_url TEXT;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS banner_url TEXT;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS business_hours JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS cuisine_categories TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS delivery_radius_km NUMERIC(5,2) NOT NULL DEFAULT 5;
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS minimum_order_cents INT NOT NULL DEFAULT 0 CHECK(minimum_order_cents >= 0);
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS status restaurant_status NOT NULL DEFAULT 'CLOSED';
ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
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
CREATE INDEX IF NOT EXISTS orders_rider_status_idx ON orders(rider_user_id, status, created_at DESC);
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
