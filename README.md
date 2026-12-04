# Mahbub Food Delivery

Customer, restaurant-owner, and rider foundation for a multi-vendor food-delivery platform, built as a TypeScript monorepo with an Express API and a React web client.

## Tech stack

- **API:** Node.js, Express, TypeScript, PostgreSQL (`pg`), Zod validation, JWT auth, bcrypt, Nodemailer, Vonage WhatsApp sandbox
- **Web:** React 18, Vite, TypeScript, Tailwind CSS
- **Infrastructure:** Docker Compose, Mailpit (dev email capture), Nginx (production web image)

## Features

### Customer

- Registration and login with bcrypt password hashing
- JWT access tokens (15 minutes) and rotating, single-use refresh tokens (30 days). The refresh token lives only in an `HttpOnly` cookie that page scripts cannot read; the access token is kept in memory, never in browser storage. Sessions survive reloads and stay in sync across tabs, and **Sign out** revokes the refresh token and signs out every open tab
- One-time email verification (including resend) and forgot/reset-password flows
- Multiple delivery addresses with a single default address
- Restaurant favorites / wishlist
- Restaurant browser with search (name, cuisine, or city), cuisine tags, business hours, an "open now" check against the published hours, menu-first ordering, guided option selection (single choices are radio buttons), and a calculated cart
- The cart is saved per account in the browser, so it survives switching tabs, adding an address, a cancelled Stripe checkout, and page reloads. A restored cart is re-priced from the live menu, and items or options that are gone are removed
- Server-authoritative checkout: clients submit menu item IDs, a delivery address, and an optional coupon; prices, item discounts, coupon discounts, selection rules, and minimum orders are recalculated on the API
- Live order tracking: active orders refresh every 15 seconds and show a progress bar, line items with options, totals, the restaurant's phone number, and a status timeline
- A written [cancellation policy](#cancellation-policy) that the API enforces and the app shows at checkout and on every active order: free cancellation until the restaurant accepts, then a cancellation request the restaurant approves or declines. Cancelling opens a dialog with the refund outcome and a reason instead of a browser prompt, and **Get help** opens a support request for that order
- Order history with line items, coupon savings, delivery address, rider name, and a status timeline
- Notification center with unread tracking, order lifecycle alerts, channel preferences, email delivery, push permission, and live polling
- Card payments use Stripe Checkout; Mahbub never collects or stores card details or payment tokens
- Checkout supports cash on delivery or Stripe Checkout. Card details are entered on Stripe’s hosted page; unpaid Stripe orders stay hidden from the kitchen until payment succeeds
- Paid card orders are refunded in full automatically when the restaurant rejects them or does not answer in time. A payment that completes after its order was cancelled is refunded too, and leaving Stripe through the cancel link closes the checkout page so it can no longer be paid
- Leaving Stripe keeps you signed in, whether through Stripe's cancel link or the browser's Back button: Stripe returns you to the web origin you started from, and the session cookie is first-party in development. An unpaid card order offers **Finish payment** (back to the same Stripe page) and **Cancel order**. A customer has at most one open card checkout: placing another order closes the previous one, so it cannot be paid later and its coupon or loyalty reward can be used again
- When the API cannot be reached on a page load, the app shows a retry screen and restores the session once the API is back, instead of asking you to sign in again
- Cash-on-delivery limits: once a customer has cancelled 3 cash orders within 7 days (including orders the restaurant cancels at their request), they pay by card until fewer than 3 of those cancellations fall within the last 7 days, and at most 3 cash orders can be in progress at once. Checkout shows why cash is unavailable and when it returns, and the cancel dialog warns before the cancellation that would pause it. The numbers are configurable
- Cancelled orders (rejected, expired, or abandoned at Stripe) return any RM2 loyalty reward that was redeemed on them
- Delivered orders support separate, one-time reviews for the restaurant and the rider, available from order history, restaurant menus, and delivery notifications; restaurant pages show anonymized customer feedback and rating summaries
- Loyalty balance and ledger (1 point per RM 1 on delivered orders), with a personal one-use RM2 coupon unlocked for every 60-point milestone
- Responsive React + Tailwind account shell

### Restaurant owner

- Role-based registration and sign-in (`Customer`, `Restaurant owner`, or `Rider`) with the correct workspace opened for each account
- Multi-restaurant owner workspace: choose a managed restaurant, claim an unassigned existing restaurant, or create a new one. After a claim, the owner sees only orders placed from that point, so earlier customers' details stay private
- Restaurant profile management: logo and banner (JPG, PNG, or WebP), address, phone, description, and cuisine categories
- Weekly business hours for every day, delivery radius, minimum order, and Open / Busy / Closed controls that take effect immediately. Checkout enforces the published schedule in Malaysia time, including hours that run past midnight, and rejects addresses beyond the restaurant's radius using straight-line distance
- Menu catalogue with categories, item pricing, image uploads, display order, availability (including a one-tap "Mark sold out"), and preparation times. Phone photos are resized in the browser before upload
- Configurable variation and add-on groups with choices, availability, selection limits, and price adjustments. A required group must have enough available options to be orderable, and a fixed discount must be less than the item price
- Item-level percentage or fixed-amount discounts with start/end scheduling
- Promotion alerts for customer accounts, with an owner-controlled “Notify customers” action for active offers. Each menu item can broadcast its offer once per `PROMOTION_NOTIFY_COOLDOWN_HOURS` (24 by default), and customers who turn promotions off receive nothing
- Kitchen order queue: accept or reject pending orders, then mark them preparing and ready for pickup. Each order shows the chosen options, the time left before it is cancelled automatically, the delivery contact, and the rider once one has it. Oldest active orders come first
- New-order alerts: a chime, the pending count in the tab title, and a browser notification (after the owner turns alerts on)
- Rejecting or cancelling asks for a reason, which the customer receives. An accepted order can still be cancelled (with a full card refund) until a rider takes it. Orders whose card payment was refunded cannot be accepted or cooked
- Customer cancellation requests appear on the order with the customer's reason, a chime, and a browser notification. The kitchen agrees (the order is cancelled and a card payment refunded) or keeps the order with a reason the customer receives; the next kitchen step waits for that answer

### Rider

- Dedicated rider registration and a protected rider workspace
- Standalone rider-authority verification queue at `/authority/riders` for administrator review
- Removing a verification document or cancelling a submission resets the rider to `DRAFT`, forces them offline, and requires a new approval. A suspended rider cannot resubmit, cancel, or remove documents; only operations can lift a suspension
- Available-order list for meals marked ready by the restaurant, refreshed every 15 seconds while online. It shows the delivery area only; the customer's name, phone, and street address appear once the rider accepts the pickup. Each order shows the estimated earning, and kitchens are sorted nearest first when the rider's location is known. Riders never see orders they placed themselves
- Pickup assigns the rider to the order and moves it to `PICKED_UP` (one active delivery at a time). The active delivery has navigation links to the restaurant and to the customer (from the phone's current location) and call buttons for both
- A rider who cannot finish a delivery can release it with a reason; the order returns to the ready queue and the reason is kept on the order timeline
- Confirm delivery with a photo (taken with the phone camera and resized before upload) to mark the order `DELIVERED` and credit customer loyalty points

### Platform

- Seeded sample restaurants, expanded menus (mains, drinks, desserts), business hours, cuisine tags, and demo coupons (`WELCOME10`, `DELIVERY5`, `MAHBUB10`)
- PostgreSQL schema, Docker Compose stack, Mailpit for development email, and Docker images for API and web

## Project structure

```
.
├── apps/
│   ├── api/                # Express + TypeScript API
│   │   └── src/
│   │       ├── auth.ts     # JWT issuing/verification, password hashing
│   │       ├── db/         # Pool, migrations, schema + seed data
│   │       ├── files.ts    # Serves stored images (public and signed private links)
│   │       ├── mailer.ts   # Nodemailer / Mailpit integration
│   │       ├── storage.ts  # Image storage: local disk or S3-compatible bucket
│   │       ├── stripe.ts   # Stripe Checkout sessions and webhook signatures
│   │       ├── whatsapp.ts # Vonage WhatsApp sandbox sender
│   │       ├── routes.ts   # REST endpoints
│   │       └── server.ts   # App entrypoint
│   └── web/                # React + Vite + Tailwind client
│       └── src/
│           ├── main.tsx    # Auth, customer shell, restaurant workspace, rider workspace
│           ├── account.tsx # Customer account panels (addresses, orders, …)
│           └── api.ts      # Fetch helper: in-memory access token, cookie-based session renewal
├── docker-compose.yml
├── package.json             # npm workspaces root
└── .env.example
```

## Prerequisites

- Node.js 20+
- Docker Desktop (or a compatible Docker engine + Compose)

## Run locally (API/web on host, DB in Docker)

Recommended for day-to-day development. Run from the repository root:

```bash
cp .env.example .env
docker compose up -d db mailpit
npm install
npm run db:migrate
npm run dev
```

| Service | URL                   |
| ------- | --------------------- |
| Web     | http://localhost:5173 |
| API     | http://localhost:4000 |
| Mailpit | http://localhost:8025 |

API health check: `http://localhost:4000/health`.

Registration and password-reset emails are captured by Mailpit at http://localhost:8025 — they are not sent to a real inbox in development.

### Rerun after code or schema changes

```bash
docker compose up -d db mailpit
npm install                  # only if dependencies changed
npm run db:migrate           # always after adding a file under apps/api/src/db/migrations
npm run dev
```

## Run with Docker (full stack)

Use this when you want every service in containers:

```bash
cp .env.example .env
docker compose up -d --build
docker compose run --rm api npm run db:migrate:prod
```

Then open http://localhost:5173.

### Rerun after code or schema changes

```bash
docker compose up -d --build
docker compose run --rm api npm run db:migrate:prod
```

`--build` rebuilds the API and web images so containers pick up your latest source.

Both images build from the repository root and install dependencies with `npm ci` from `package-lock.json`, so containers run the same package versions as local development. The API container runs as the unprivileged `node` user, and the web image's Nginx sends long-lived cache headers for fingerprinted assets plus security headers, including a Content Security Policy for the app and Google Maps.

Stop the stack:

```bash
docker compose down
```

Wipe Postgres data and uploaded images as well (destructive):

```bash
docker compose down -v
```

## Environment variables

Copy `.env.example` to `.env` and adjust as needed:

```
NODE_ENV=development
PORT=4000
DATABASE_URL=postgresql://food_delivery:food_delivery@localhost:5432/food_delivery
JWT_ACCESS_SECRET=replace-with-a-long-random-secret
JWT_REFRESH_SECRET=replace-with-another-long-random-secret
APP_URL=http://localhost:5173
API_URL=http://localhost:4000
VITE_API_URL=
CSP_API_ORIGIN=http://localhost:4000
AUTH_COOKIE_SECURE=
AUTH_COOKIE_SAME_SITE=strict
STORAGE_DRIVER=local
STORAGE_LOCAL_DIR=uploads
STORAGE_S3_BUCKET=
STORAGE_S3_REGION=
STORAGE_S3_ENDPOINT=
STORAGE_S3_FORCE_PATH_STYLE=false
STORAGE_S3_PREFIX=
STORAGE_PUBLIC_BASE_URL=
SMTP_HOST=localhost
SMTP_PORT=1025
SMTP_USER=
SMTP_PASSWORD=
SMTP_FROM=no-reply@mahbub-food.local
PENDING_ORDER_EXPIRY_HOURS=2
CASH_CANCELLATION_LIMIT=3
CASH_CANCELLATION_WINDOW_DAYS=7
CASH_ACTIVE_ORDER_LIMIT=3
VONAGE_API_KEY=your-vonage-api-key
VONAGE_API_SECRET=your-vonage-api-secret
VONAGE_SIGNATURE_SECRET=your-vonage-signature-secret
VONAGE_WHATSAPP_FROM=14157386102
VONAGE_MESSAGES_API_URL=https://messages-sandbox.nexmo.com/v1/messages
VONAGE_DEFAULT_COUNTRY_CODE=60
STRIPE_SECRET_KEY=sk_test_your_secret_key
STRIPE_PUBLISHABLE_KEY=pk_test_your_publishable_key
STRIPE_WEBHOOK_SECRET=whsec_your_webhook_secret
STRIPE_CHECKOUT_EXPIRES_MINUTES=30
STRIPE_CURRENCY=myr
PROMOTION_NOTIFY_COOLDOWN_HOURS=24
VITE_GOOGLE_MAPS_API_KEY=your-browser-restricted-google-maps-key
VITE_GOOGLE_MAPS_MAP_ID=344249d71a3e2b5d34632aae
GOOGLE_GEOCODING_API_KEY=your-server-geocoding-key
```

Notes:

- **Sessions.** Sign-in sets the refresh token as an `HttpOnly`, `SameSite=Strict` cookie scoped to `/api/auth`, and returns only the 15-minute access token, which the web app keeps in memory. On a reload or when the access token expires, the app calls `POST /api/auth/refresh`; the browser sends the cookie and the API rotates it. Open tabs take turns renewing (Web Locks), so they never invalidate each other's cookie. The cookie is `Secure` when `NODE_ENV=production`; override with `AUTH_COOKIE_SECURE`. Host the web app and API on the same site (for example `app.example.com` and `api.example.com`); if they must live on unrelated domains, set `AUTH_COOKIE_SAME_SITE=none` (HTTPS only) and expect browsers that block third-party cookies to sign users out.
- **Development API proxy.** Leave `VITE_API_URL` empty for `npm run dev`: the app calls `/api` on its own origin and Vite forwards it to `API_URL`. The refresh cookie is then first-party whether you open `http://localhost:5173`, `http://127.0.0.1:5173`, or a LAN address. With an absolute `VITE_API_URL`, opening the app on `127.0.0.1` while the API is on `localhost` makes them different sites, so the browser drops the `SameSite=Strict` cookie and every full page load (including the return from Stripe) asks you to sign in. `APP_URL` entries on `localhost` also trust the same port on `127.0.0.1`, and the other way round; add a LAN origin to `APP_URL` before opening the app from a phone.
- **Caching.** Every `/api` response is sent with `Cache-Control: no-store`, so neither the browser nor a proxy keeps a copy of orders, addresses, or account details. Images under `/files` keep their own rules: public images are cached for a year, private files are `private, no-store`.
- **Images.** Logos, banners, menu photos, rider documents, and delivery proofs are stored as files, not in the database. Uploaded images are re-encoded before storage, which removes EXIF, GPS, XMP, IPTC, and other embedded metadata while preserving EXIF orientation in the pixels. `npm run db:migrate` does the same for files already in storage that still contain that metadata, and leaves clean files unchanged. Rows hold a reference such as `upload:public/<uuid>.png`, and API responses turn it into a URL under `${API_URL}/files/...`, so `API_URL` must be the address browsers use to reach the API. Restaurant and menu images are public and cached for a year. Rider documents and delivery proofs are private: they are only reachable through signed links that expire after about an hour and are issued only to users allowed to see them. Replacing or deleting an image deletes its file.
- **Storage drivers.** `STORAGE_DRIVER=local` (the default) writes to `STORAGE_LOCAL_DIR`, which is `apps/api/uploads` for `npm run dev` and the `api_uploads` volume in Docker Compose. For several API instances or hosts with temporary disks, use `STORAGE_DRIVER=s3` with `STORAGE_S3_BUCKET` and `STORAGE_S3_REGION` (plus `STORAGE_S3_ENDPOINT` and `STORAGE_S3_FORCE_PATH_STYLE=true` for MinIO or other S3-compatible services). Credentials come from the standard AWS variables or an IAM role, and the bucket can stay private because the API streams images to browsers. To serve public images straight from a CDN or public bucket, set `STORAGE_PUBLIC_BASE_URL` to the URL that maps to the bucket (including `STORAGE_S3_PREFIX`); private files still go through signed API links. The API refuses to start when the storage configuration is unusable.
- **Older data.** `npm run db:migrate` moves images that earlier versions saved inline in the database into the configured storage, and re-encodes stored files that still contain EXIF, GPS, XMP, or IPTC. It is safe to re-run. A value that is not a valid PNG, JPEG, or WebP image is left in place and logged.
- For **local `npm run dev`**, `SMTP_HOST=localhost` and `DATABASE_URL=…@localhost:5432…` are correct because Mailpit and Postgres are published on the host.
- The web Vite config reads the root `.env`, so add `VITE_GOOGLE_MAPS_API_KEY` and `VITE_GOOGLE_MAPS_MAP_ID` there for local development (or export them before starting Vite). Vite does not load arbitrary TOML files automatically.
- For the **API container**, `docker-compose.yml` overrides `SMTP_HOST=mailpit` and `DATABASE_URL=…@db:5432…` so those services resolve on the Compose network.
- Pending orders that have not been accepted within `PENDING_ORDER_EXPIRY_HOURS` (2 by default) are automatically cancelled; card orders count from the moment they were paid. The API checks at startup, every 15 minutes, and when customer or restaurant order lists are loaded (at most every 30 seconds per API instance).
- Cash on delivery is paused for a customer who has cancelled `CASH_CANCELLATION_LIMIT` (3) cash orders within `CASH_CANCELLATION_WINDOW_DAYS` (7), until fewer than that many cancellations fall within the window. Counted are the customer cancelling an order and the restaurant agreeing to their cancellation request; rejections and cancellations by the restaurant and automatic expiry are not. `CASH_ACTIVE_ORDER_LIMIT` (3) caps the cash orders a customer can have in progress at once. Card payment stays available, and `0` switches a limit off. `npm run db:migrate` records earlier customer cancellations from the order timeline, so the pause applies to recent ones straight away.
- The customer **Account → Addresses** panel draws the map with `VITE_GOOGLE_MAPS_API_KEY` (Maps JavaScript API, Map ID `344249d71a3e2b5d34632aae`). Place search, reverse lookup, restaurant location geocoding, and geocoding old saved addresses for radius checks go through the API using `GOOGLE_GEOCODING_API_KEY`, so the Geocoding key stays off the browser. Restrict the map key to HTTP referrers and the geocoding key to the Geocoding API.
- To enable WhatsApp alerts, set `VONAGE_API_KEY` and `VONAGE_API_SECRET` in `.env`. Messages go through the [Vonage Messages API sandbox](https://dashboard.nexmo.com/messages/sandbox) (`VONAGE_MESSAGES_API_URL` and `VONAGE_WHATSAPP_FROM=14157386102` by default). Allow-list your personal WhatsApp number on that sandbox page, then save the same number in **Account → Notifications** and turn on WhatsApp. Malaysian numbers without a country code use `VONAGE_DEFAULT_COUNTRY_CODE=60`. Sandbox text messages only work inside the 24-hour customer-care window after you message the sandbox number. If you configure inbound or status callbacks, also set `VONAGE_SIGNATURE_SECRET` from Vonage's API settings; unsigned callbacks, invalid JWTs, and bodies that do not match the signed `payload_hash` are rejected. Mailpit is still only for email.
- To enable Stripe Checkout, set `STRIPE_SECRET_KEY` and `STRIPE_PUBLISHABLE_KEY` in local `.env` only. The secret key never goes to the browser. Choosing **Pay with Stripe** creates an unpaid order, then redirects to Stripe’s hosted page. After payment, the success URL calls `POST /api/orders/stripe/sync`, and `POST /api/webhooks/stripe` is the source of truth when a webhook secret is configured (`stripe listen --forward-to localhost:4000/api/webhooks/stripe`). Payment confirmation matches the stored Checkout Session ID, configured currency, and order total. `charge.refunded` records a full or partial refund, including one issued in the Stripe Dashboard, and `charge.dispute.*` records the dispute for the restaurant and for authority staff. Unpaid Stripe orders are hidden from the kitchen. Use `STRIPE_CURRENCY=myr` unless your Stripe account needs another test currency.
- Refunds go through the Stripe Refunds API with one idempotency key per order, so retries never refund twice. An order shows `REFUND_PENDING` until Stripe accepts the refund and `REFUNDED` afterwards; failed attempts (for example while Stripe is unreachable) are retried every 15 minutes. The API logs a warning at startup when `STRIPE_SECRET_KEY` is set without `STRIPE_WEBHOOK_SECRET`, because without the webhook a payment is only recorded if the customer's browser returns to the success page.
- Stripe and Vonage credentials stay in the local `.env` file, which is gitignored and is never committed. `.env.example` only has empty placeholders.

## Database schema

Defined in `apps/api/src/db/migrations/001_schema.sql`. Later changes belong in a new numbered file in that directory. `npm run db:migrate` takes a Postgres advisory lock and applies only versions that are not already recorded in `schema_migrations`:

| Area         | Tables                                                                                                                                                        |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth / users | `users`, `auth_tokens`                                                                                                                                        |
| Customer     | `addresses`, `favorites`, `reviews`, `loyalty_ledger`, `loyalty_reward_coupons`                                                                               |
| Restaurant   | `restaurants`                                                                                                                                                 |
| Menu         | `menu_categories`, `menu_items`, `menu_item_variations`, `menu_item_variation_options`, `menu_item_add_on_groups`, `menu_item_add_ons`, `menu_item_discounts` |
| Promotions   | `coupons`                                                                                                                                                     |
| Orders       | `orders`, `order_items`, `order_status_events`                                                                                                                |

Migrations are idempotent (`IF NOT EXISTS` / `ON CONFLICT`) and also seed sample restaurants, categories, items, variations, add-ons, coupons, and one active discount for demos. Orders store subtotal, coupon discount, delivery address snapshot, and optional rider assignment.

## API surface

### Auth (public)

```
POST /api/auth/register
POST /api/auth/login
POST /api/auth/resend-verification
POST /api/auth/verify-email
POST /api/auth/forgot-password
POST /api/auth/reset-password
POST /api/auth/refresh
POST /api/auth/logout
```

`POST /api/auth/login` sets the refresh token as an `HttpOnly` cookie and returns `{ user, accessToken }`. `POST /api/auth/refresh` reads that cookie, rotates it, and returns a new `accessToken`; each refresh token works once. `POST /api/auth/logout` revokes the cookie's refresh token and clears the cookie. Resetting a password revokes every refresh token for the account. Browser clients must send these requests with `credentials: 'include'`.

Email links use `/verify-email?token=…` and `/reset-password?token=…`. The web app serves those client-side routes (including from the production Nginx image) so links opened from email work.

Register as **Customer**, **Restaurant owner**, or **Rider**. Accounts default to `CUSTOMER` when no role is sent.

### Customer (bearer access token)

```
GET    /api/me
GET    /api/addresses
POST   /api/addresses
DELETE /api/addresses/:id
PATCH  /api/addresses/:id/default
GET    /api/geocode?query=
GET    /api/geocode/reverse?lat=&lng=
GET    /api/favorites
POST   /api/favorites/:restaurantId
DELETE /api/favorites/:restaurantId
GET    /api/orders
GET    /api/orders/:id
POST   /api/orders
POST   /api/orders/:id/cancel
POST   /api/orders/:id/cancellation-request
DELETE /api/orders/:id/cancellation-request
POST   /api/orders/stripe/sync
POST   /api/orders/:id/cancel-unpaid
POST   /api/orders/:id/checkout
GET    /api/checkout/options
GET    /api/billing/config
POST   /api/webhooks/stripe
GET    /api/coupons?restaurantId=
GET    /api/reviews
POST   /api/reviews
GET    /api/loyalty
GET    /api/notifications
PATCH  /api/notifications/:id/read
POST   /api/notifications/read-all
GET    /api/notification-preferences
PUT    /api/notification-preferences
POST   /api/notification-preferences/test-whatsapp
POST   /api/webhooks/vonage/inbound
POST   /api/webhooks/vonage/status
```

### Website Preview

<img alt="Customer restaurant list, with kitchens open, busy, and closed" src="docs/preview/restaurants.png" />
<img alt="Mahbub Bistro menu, hours, reviews, and cart" src="docs/preview/menu.png" />
<img alt="Customer orders in pending, preparing, picked up, cancelled, and delivered states" src="docs/preview/orders.png" />
<img alt="Restaurant kitchen queue with a new order and one already being prepared" src="docs/preview/kitchen.png" />

Order placement, restaurant acceptance, rider pickup, and delivery create notification events for the customer. A delivered-order notification offers separate restaurant and rider review actions, and each review is limited to the customer’s own delivered order. Email deliveries are sent through Mailpit/SMTP. WhatsApp deliveries use the Vonage Messages API sandbox; provider message IDs are stored in the delivery history. The notification center polls for new events every 30 seconds and exposes delivery-channel preferences for email, WhatsApp, push, and real-time updates.

### Customer menu and checkout (bearer access token)

```
GET  /api/restaurants?q=
GET  /api/restaurants/:id/menu
GET  /api/coupons?restaurantId=
POST /api/orders
```

`GET /api/restaurants` accepts an optional `q` that matches the restaurant name, city, or a cuisine tag, and each restaurant carries `isOpenNow` (its published hours, in Malaysia time).

`POST /api/orders` accepts menu item IDs, quantities, selected variation/add-on IDs, a saved `addressId`, an optional `couponCode`, and `paymentMethod` (`CASH` or `STRIPE`). Checkout verifies the saved address is within the restaurant's geocoded delivery radius; missing address or restaurant coordinates are geocoded and saved on demand. Stripe orders create a Checkout Session and return `checkoutUrl`; the kitchen only sees the order after Stripe reports payment. Stripe sends the customer back to the `Origin` that placed the order when it is one of the trusted `APP_URL` origins, otherwise to the first `APP_URL`. Placing an order first closes the customer's other unpaid card checkouts. `POST /api/orders/:id/checkout` returns the open Stripe page of an unpaid order (`checkoutUrl`), or `{ "paid": true }` when the payment already went through. Cash orders need no saved card. The API does **not** accept a customer-supplied total or unit price. Coupons may be platform-wide, restaurant-specific, or a customer-owned RM2 loyalty reward. Each loyalty reward is unlocked at a 60-point milestone, works at any restaurant, and is redeemed only once.

### Cancellation policy

The API applies the policy in `apps/api/src/cancellationPolicy.ts`, and every customer order in `GET /api/orders` and `GET /api/orders/:id` carries its result as `cancellation: { action, refund, message }`, so the app shows exactly the rule the API enforces. There is never a cancellation fee.

| Order stage                                 | What the customer can do                                                                                                  | Money                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Waiting for card payment                    | Cancel at any time (`POST /api/orders/:id/cancel`)                                                                        | Not charged; the Stripe page is closed    |
| Waiting for the restaurant (`PENDING`)      | Cancel at any time, with an optional reason                                                                               | A card payment is refunded in full        |
| Accepted, preparing, or ready, no rider yet | Ask the restaurant (`POST /api/orders/:id/cancellation-request` with a `reason`); withdraw with `DELETE` until it answers | Refunded in full if the restaurant agrees |
| With the rider, delivered, or cancelled     | Nothing; **Get help** opens a support request for the order                                                               | Handled by support                        |

One request per order: after a restaurant declines, the customer cannot ask again. The restaurant answers with `APPROVE_CANCELLATION` or `DECLINE_CANCELLATION` (with a `note` the customer receives) on `PATCH /api/owner/orders/:id`, and cannot mark the order preparing or ready until it does. A rider pickup closes a request the restaurant did not answer. The restaurant can still reject or cancel orders itself, and orders it does not accept in time are cancelled automatically; every cancellation refunds a card payment in full and returns a redeemed coupon or loyalty reward.

Cash orders the customer cancels count toward the cash-on-delivery limits described in the notes above. `GET /api/checkout/options` returns `stripeEnabled` and `cashOnDelivery` (`available`, a customer-facing `reason`, `availableAgainAt`, `recentCancellations`, `activeOrders`, and the configured limits), and `POST /api/orders` refuses a cash order while `available` is false.

### Restaurant owner (bearer access token, `RESTAURANT` role)

```
GET    /api/owner/restaurants
GET    /api/owner/restaurant
POST   /api/owner/restaurant
PUT    /api/owner/restaurant
PATCH  /api/owner/restaurant/status
POST   /api/owner/restaurant/:id/claim
GET    /api/owner/analytics?restaurantId=&range=7d|30d|90d|all
GET    /api/owner/analytics/export?restaurantId=&range=7d|30d|90d|all
GET    /api/owner/orders
PATCH  /api/owner/orders/:id
GET    /api/owner/menu
POST   /api/owner/menu/categories
PUT    /api/owner/menu/categories/:id
DELETE /api/owner/menu/categories/:id
POST   /api/owner/menu/items
PUT    /api/owner/menu/items/:id
PATCH  /api/owner/menu/items/:id/availability
DELETE /api/owner/menu/items/:id
```

`GET /api/owner/restaurants` returns restaurants already managed by the owner plus unassigned restaurants available to claim. `POST /api/owner/restaurant` creates another restaurant; profile, menu, and order endpoints accept an optional `?restaurantId=` so each workspace is scoped to the selected restaurant. `PATCH /api/owner/restaurant/status` sets `OPEN`, `BUSY`, or `CLOSED` on its own, and `PATCH /api/owner/menu/items/:id/availability` marks an item sold out without changing its options. `PATCH /api/owner/orders/:id` accepts `ACCEPT`, `REJECT`, `PREPARE`, `READY`, or `CANCEL` (for an accepted order no rider has taken yet; a `note` with the reason is required), and `APPROVE_CANCELLATION` or `DECLINE_CANCELLATION` (a `note` is required) to answer a customer's cancellation request. The order list returns active orders first, oldest first, then up to 200 orders in total, with each line's chosen options, the `acceptBy` deadline for pending orders, the rider name and pickup time, and any `cancellationRequest`. The **Menu & pricing** workspace manages categories and items (including item-specific prices). Logo, banner, and item images are uploaded as PNG, JPEG, or WebP (checked by file signature), saved to file storage, and returned as URLs. When saving a profile or item, send back the image URL the API returned to keep the current image, a new data URL to replace it, or `null` to remove it. URLs pointing at another restaurant's or item's file are rejected.

### Rider (bearer access token, `RIDER` role)

```
GET   /api/rider/dashboard
GET   /api/rider/profile
PUT   /api/rider/profile
GET   /api/rider/vehicles
POST  /api/rider/vehicles
PUT   /api/rider/vehicles/:id
GET   /api/rider/verification
POST  /api/rider/verification/submit
DELETE /api/rider/verification/documents/:documentId
POST  /api/rider/verification/cancel
PATCH /api/rider/availability
POST  /api/rider/location
GET   /api/rider/orders/available
GET   /api/rider/orders/active
GET   /api/rider/orders/:id/route
POST  /api/rider/orders/:id/pickup
POST  /api/rider/orders/:id/release
POST  /api/rider/orders/:id/deliver
GET   /api/rider/earnings?period=TODAY|WEEK|MONTH
GET   /api/rider/trips
```

Rider registrations begin in `DRAFT`. A rider adds an active vehicle, submits document images, and waits for an operations administrator to approve the profile before they can switch online or claim a delivery. Location updates maintain a current location snapshot and an auditable location history. Pickup changes availability to `ON_DELIVERY`; completing a delivery requires a proof image and creates a unique delivery proof plus immutable pending earnings record in the same transaction. `POST /api/rider/orders/:id/release` takes a `reason`, puts the order back to `READY` without a rider, and sets the rider online again. "Today" and "this week" earnings follow the Malaysian calendar, and the unpaid total includes earnings operations has approved but not yet paid.

Route handoff uses a Google Maps Directions URL built from the rider’s latest location and the assigned delivery address, so live traffic and turn-by-turn navigation remain in the navigation provider rather than being simulated in Mahbub. The authority workspace sets the durable earnings policy for future deliveries: a base fee plus a percentage of the order total. `RIDER_EARNING_BASE_CENTS` (default RM3) and `RIDER_EARNING_PERCENT` (default 10%) are used only as the first-run defaults.

### Rider operations administrator (additional authority capability)

Authority administrators retain their normal customer account and can sign in as a customer or through the standalone authority workspace. The authority sign-in requests the `ADMIN` access mode, while the API exposes the user's regular account role as `CUSTOMER` plus `isAuthorityAdmin: true`.

```
GET   /api/admin/riders
PATCH /api/admin/riders/:userId/verification
PATCH /api/admin/riders/:userId/documents/:documentId
DELETE /api/admin/riders/:userId/documents/:documentId
POST  /api/admin/riders/:userId/verification/cancel
GET   /api/admin/analytics?range=7d|30d|90d|all
GET   /api/admin/analytics/export?range=7d|30d|90d|all
GET   /api/admin/rider-payout-policy
PUT   /api/admin/rider-payout-policy
GET   /api/admin/rider-payouts
PATCH /api/admin/rider-payouts/:id
GET   /api/admin/support-tickets
GET   /api/admin/support-tickets/:id
PATCH /api/admin/support-tickets/:id
POST  /api/admin/support-tickets/:id/messages
```

The standalone administrator page at `/authority/riders` reviews submitted document images, active vehicle information, and verification status. It can approve, reject, suspend, remove evidence, or cancel a submission. Removing evidence or cancelling a submission resets the rider to `DRAFT`; non-approved riders are forced offline and cannot claim deliveries. The same page configures future-delivery earnings, maintains the payout ledger through `PENDING → APPROVED → PAID` (or `VOID`), and provides a customer-support queue with case priority, customer-visible replies, and internal notes. Marking a record paid stores an internal settlement reference; it does not initiate a bank transfer.

### Customer support

```
GET  /api/support-tickets
POST /api/support-tickets
GET  /api/support-tickets/:id
POST /api/support-tickets/:id/messages
```

Customers can open a secure support request from **Account → Support**, optionally tied to one of their orders. Authority staff triage requests in the authority workspace, set the priority and status, respond to customers, and keep operational notes private. A customer reply reopens a resolved case so it cannot be silently lost during a rush.

## Available scripts

Run from the repository root (npm workspaces):

| Command              | Description                                        |
| -------------------- | -------------------------------------------------- |
| `npm run dev`        | Run API and web concurrently in watch mode         |
| `npm run build`      | Build API and web for production                   |
| `npm run test`       | Run the API and browser-component test suites      |
| `npm run typecheck`  | Type-check the API and web app                     |
| `npm run lint`       | Run ESLint                                         |
| `npm run db:migrate` | Apply versioned database migrations (local / host) |

Inside the API container use `npm run db:migrate:prod`.

## Production checklist

Before deploying:

- Set strong, unique values for `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET`
- Use a managed PostgreSQL instance rather than the bundled container
- Configure a real SMTP provider in place of Mailpit
- Place the web and API behind HTTPS, on the same site (for example `app.example.com` and `api.example.com`) so the `SameSite=Strict` refresh cookie is sent. Set `VITE_API_URL` to the browser-facing API base and `CSP_API_ORIGIN` to that API's origin (scheme, host, and port only — no `/api` path) before building the web image. Leave `AUTH_COOKIE_SECURE` unset (secure by default in production)
- Set `API_URL` to the public HTTPS address of the API; image links are built from it
- Configure Stripe Checkout (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and the webhook endpoint, and HTTPS success/cancel URLs). Do not collect raw card numbers in this service.
- Configure `APP_URL` with every trusted web origin (comma-separated; the first one is used for links in emails, and Stripe returns customers to the trusted origin they checked out from), set `TRUST_PROXY=true` only behind a trusted proxy, and set `REDIS_URL` before running more than one API instance so rate limits are shared. Docker Compose sets `REDIS_URL=redis://redis:6379`.
- Monitor `/health` for liveness and `/ready` for database readiness. The API emits JSON request logs and shuts down gracefully on `SIGTERM`/`SIGINT`.
- Use `STORAGE_DRIVER=s3` with a private bucket when running more than one API instance or on hosts with temporary disks; with `local`, back up the uploads volume alongside the database

## License

GNU General Public License v3.0. See `LICENSE` for the full text.
