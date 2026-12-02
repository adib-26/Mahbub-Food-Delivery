# Mahbub Food Delivery

Customer, restaurant-owner, and rider foundation for a multi-vendor food-delivery platform, built as a TypeScript monorepo with an Express API and a React web client.

## Tech stack

- **API:** Node.js, Express, TypeScript, PostgreSQL (`pg`), Zod validation, JWT auth, bcrypt, Nodemailer, Vonage WhatsApp sandbox
- **Web:** React 18, Vite, TypeScript, Tailwind CSS
- **Infrastructure:** Docker Compose, Mailpit (dev email capture), Nginx (production web image)

## Features

### Customer

- Registration and login with bcrypt password hashing
- JWT access tokens (15 minutes) and rotating refresh tokens (30 days)
- One-time email verification (including resend) and forgot/reset-password flows
- Multiple delivery addresses with a single default address
- Restaurant favorites / wishlist
- Restaurant browser with cuisine tags, business hours, menu-first ordering, guided option selection, and a calculated cart
- Server-authoritative checkout: clients submit menu item IDs, a delivery address, and an optional coupon; prices, item discounts, coupon discounts, selection rules, and minimum orders are recalculated on the API
- Order history with line items, coupon savings, delivery address, rider name, and a status timeline
- Notification center with unread tracking, order lifecycle alerts, channel preferences, email delivery, push permission, and live polling
- Card payments use Stripe Checkout; Mahbub never collects or stores card details or payment tokens
- Checkout supports cash on delivery or Stripe Checkout. Card details are entered on Stripe’s hosted page; unpaid Stripe orders stay hidden from the kitchen until payment succeeds
- Delivered orders support separate, one-time reviews for the restaurant and the rider, available from order history, restaurant menus, and delivery notifications; restaurant pages show anonymized customer feedback and rating summaries
- Loyalty balance and ledger (1 point per RM 1 on delivered orders), with a personal one-use RM2 coupon unlocked for every 60-point milestone
- Responsive React + Tailwind account shell

### Restaurant owner

- Role-based registration and sign-in (`Customer`, `Restaurant owner`, or `Rider`) with the correct workspace opened for each account
- Multi-restaurant owner workspace: choose a managed restaurant, claim an unassigned existing restaurant, or create a new one
- Restaurant profile management: logo and banner (JPG, PNG, or WebP), address, phone, description, and cuisine categories
- Weekly business hours for every day, delivery radius, minimum order, and Open / Busy / Closed controls
- Menu catalogue with categories, item pricing, image uploads, display order, availability, and preparation times
- Configurable variation and add-on groups with choices, availability, selection limits, and price adjustments
- Item-level percentage or fixed-amount discounts with start/end scheduling
- Promotion alerts for customer accounts, with an owner-controlled “Notify customers” action for active offers
- Kitchen order queue: accept or reject pending orders, then mark them preparing and ready for pickup

### Rider

- Dedicated rider registration and a protected rider workspace
- Standalone rider-authority verification queue at `/authority/riders` for administrator review
- Removing a verification document or cancelling a submission resets the rider to `DRAFT`, forces them offline, and requires a new approval
- Available-order list for meals marked ready by the restaurant
- Pickup assigns the rider to the order and moves it to `PICKED_UP` (one active delivery at a time)
- Confirm delivery to mark the order `DELIVERED` and credit customer loyalty points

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
│   │       ├── mailer.ts   # Nodemailer / Mailpit integration
│   │       ├── stripe.ts   # Stripe Checkout sessions and webhook signatures
│   │       ├── whatsapp.ts # Vonage WhatsApp sandbox sender
│   │       ├── routes.ts   # REST endpoints
│   │       └── server.ts   # App entrypoint
│   └── web/                # React + Vite + Tailwind client
│       └── src/
│           ├── main.tsx    # Auth, customer shell, restaurant workspace, rider workspace
│           ├── account.tsx # Customer account panels (addresses, orders, …)
│           └── api.ts      # Fetch helper with bearer token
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

| Service | URL |
|---------|-----|
| Web | http://localhost:5173 |
| API | http://localhost:4000 |
| Mailpit | http://localhost:8025 |

API health check: `http://localhost:4000/health`.

Registration and password-reset emails are captured by Mailpit at http://localhost:8025 — they are not sent to a real inbox in development.

### Rerun after code or schema changes

```bash
docker compose up -d db mailpit
npm install                  # only if dependencies changed
npm run db:migrate           # always after schema.sql changes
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

Stop the stack:

```bash
docker compose down
```

Wipe Postgres data as well (destructive):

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
SMTP_HOST=localhost
SMTP_PORT=1025
SMTP_USER=
SMTP_PASSWORD=
SMTP_FROM=no-reply@mahbub-food.local
PENDING_ORDER_EXPIRY_HOURS=2
VONAGE_API_KEY=your-vonage-api-key
VONAGE_API_SECRET=your-vonage-api-secret
VONAGE_WHATSAPP_FROM=14157386102
VONAGE_MESSAGES_API_URL=https://messages-sandbox.nexmo.com/v1/messages
VONAGE_DEFAULT_COUNTRY_CODE=60
STRIPE_SECRET_KEY=sk_test_your_secret_key
STRIPE_PUBLISHABLE_KEY=pk_test_your_publishable_key
STRIPE_WEBHOOK_SECRET=whsec_your_webhook_secret
STRIPE_CHECKOUT_EXPIRES_MINUTES=30
STRIPE_CURRENCY=myr
VITE_GOOGLE_MAPS_API_KEY=your-browser-restricted-google-maps-key
VITE_GOOGLE_MAPS_MAP_ID=344249d71a3e2b5d34632aae
GOOGLE_GEOCODING_API_KEY=your-server-geocoding-key
```

Notes:

- For **local `npm run dev`**, `SMTP_HOST=localhost` and `DATABASE_URL=…@localhost:5432…` are correct because Mailpit and Postgres are published on the host.
- The web Vite config reads the root `.env`, so add `VITE_GOOGLE_MAPS_API_KEY` and `VITE_GOOGLE_MAPS_MAP_ID` there for local development (or export them before starting Vite). Vite does not load arbitrary TOML files automatically.
- For the **API container**, `docker-compose.yml` overrides `SMTP_HOST=mailpit` and `DATABASE_URL=…@db:5432…` so those services resolve on the Compose network.
- Pending orders that have not been accepted within `PENDING_ORDER_EXPIRY_HOURS` (2 by default) are automatically cancelled. The API checks at startup, every 15 minutes, and whenever customer or restaurant order lists are loaded.
- The customer **Account → Addresses** panel draws the map with `VITE_GOOGLE_MAPS_API_KEY` (Maps JavaScript API, Map ID `344249d71a3e2b5d34632aae`). Place search and reverse lookup go through the API using `GOOGLE_GEOCODING_API_KEY` so the Geocoding key stays off the browser. Restrict the map key to HTTP referrers and the geocoding key to the Geocoding API.
- To enable WhatsApp alerts, set `VONAGE_API_KEY` and `VONAGE_API_SECRET` in `.env`. Messages go through the [Vonage Messages API sandbox](https://dashboard.nexmo.com/messages/sandbox) (`VONAGE_MESSAGES_API_URL` and `VONAGE_WHATSAPP_FROM=14157386102` by default). Allow-list your personal WhatsApp number on that sandbox page, then save the same number in **Account → Notifications** and turn on WhatsApp. Malaysian numbers without a country code use `VONAGE_DEFAULT_COUNTRY_CODE=60`. Sandbox text messages only work inside the 24-hour customer-care window after you message the sandbox number. Mailpit is still only for email.
- To enable Stripe Checkout, set `STRIPE_SECRET_KEY` and `STRIPE_PUBLISHABLE_KEY` in local `.env` only. The secret key never goes to the browser. Choosing **Pay with Stripe** creates an unpaid order, then redirects to Stripe’s hosted page. After payment, the success URL calls `POST /api/orders/stripe/sync`, and `POST /api/webhooks/stripe` is the source of truth when a webhook secret is configured (`stripe listen --forward-to localhost:4000/api/webhooks/stripe`). Unpaid Stripe orders are hidden from the kitchen. Use `STRIPE_CURRENCY=myr` unless your Stripe account needs another test currency.
- Stripe and Vonage credentials stay in the local `.env` file, which is gitignored and is never committed. `.env.example` only has empty placeholders.

## Database schema

Defined in `apps/api/src/db/schema.sql`:

| Area | Tables |
|------|--------|
| Auth / users | `users`, `auth_tokens` |
| Customer | `addresses`, `favorites`, `reviews`, `loyalty_ledger`, `loyalty_reward_coupons` |
| Restaurant | `restaurants` |
| Menu | `menu_categories`, `menu_items`, `menu_item_variations`, `menu_item_variation_options`, `menu_item_add_on_groups`, `menu_item_add_ons`, `menu_item_discounts` |
| Promotions | `coupons` |
| Orders | `orders`, `order_items`, `order_status_events` |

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
```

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
POST   /api/orders/stripe/sync
POST   /api/orders/:id/cancel-unpaid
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
<img width="1268" height="644" alt="Screenshot 2026-08-26 at 12 02 14 PM" src="https://github.com/user-attachments/assets/2cc2242c-b882-48b6-89ac-dd842c4c41a4" />
<img width="1235" height="666" alt="Screenshot 2026-08-26 at 12 02 51 PM" src="https://github.com/user-attachments/assets/c2b209e5-e6a6-4d82-b194-18c0445c73ee" />
<img width="1220" height="640" alt="Screenshot 2026-08-26 at 12 03 48 PM" src="https://github.com/user-attachments/assets/e71a14f4-6a6d-4863-8ee5-5d5339ab5284" />
<img width="1199" height="648" alt="Screenshot 2026-08-26 at 12 04 33 PM" src="https://github.com/user-attachments/assets/a0d4f141-d100-4504-971c-105ff4268f32" />



Order placement, restaurant acceptance, rider pickup, and delivery create notification events for the customer. A delivered-order notification offers separate restaurant and rider review actions, and each review is limited to the customer’s own delivered order. Email deliveries are sent through Mailpit/SMTP. WhatsApp deliveries use the Vonage Messages API sandbox; provider message IDs are stored in the delivery history. The notification center polls for new events every 30 seconds and exposes delivery-channel preferences for email, WhatsApp, push, and real-time updates.

### Customer menu and checkout (bearer access token)

```
GET  /api/restaurants
GET  /api/restaurants/:id/menu
GET  /api/coupons?restaurantId=
POST /api/orders
```

`POST /api/orders` accepts menu item IDs, quantities, selected variation/add-on IDs, a saved `addressId`, an optional `couponCode`, and `paymentMethod` (`CASH` or `STRIPE`). Stripe orders create a Checkout Session and return `checkoutUrl`; the kitchen only sees the order after Stripe reports payment. Cash orders need no saved card. The API does **not** accept a customer-supplied total or unit price. Coupons may be platform-wide, restaurant-specific, or a customer-owned RM2 loyalty reward. Each loyalty reward is unlocked at a 60-point milestone, works at any restaurant, and is redeemed only once.

### Restaurant owner (bearer access token, `RESTAURANT` role)

```
GET    /api/owner/restaurants
GET    /api/owner/restaurant
POST   /api/owner/restaurant
PUT    /api/owner/restaurant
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
DELETE /api/owner/menu/items/:id
```

`GET /api/owner/restaurants` returns restaurants already managed by the owner plus unassigned restaurants available to claim. `POST /api/owner/restaurant` creates another restaurant; profile, menu, and order endpoints accept an optional `?restaurantId=` so each workspace is scoped to the selected restaurant. `PATCH /api/owner/orders/:id` accepts `ACCEPT`, `REJECT`, `PREPARE`, or `READY`. The **Menu & pricing** workspace manages categories and items (including item-specific prices). Logo, banner, and item images are validated and stored as compact data URLs in this starter; for production on AWS, replace with presigned S3 / CloudFront uploads.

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
POST  /api/rider/orders/:id/deliver
GET   /api/rider/earnings?period=TODAY|WEEK|MONTH
GET   /api/rider/trips
```

Rider registrations begin in `DRAFT`. A rider adds an active vehicle, submits document images, and waits for an operations administrator to approve the profile before they can switch online or claim a delivery. Location updates maintain a current location snapshot and an auditable location history. Pickup changes availability to `ON_DELIVERY`; completing a delivery requires a proof image and creates a unique delivery proof plus immutable pending earnings record in the same transaction.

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

| Command | Description |
|---------|-------------|
| `npm run dev` | Run API and web concurrently in watch mode |
| `npm run build` | Build API and web for production |
| `npm run test` | Run the API test suite |
| `npm run db:migrate` | Apply database migrations (local / host) |

Inside the API container use `npm run db:migrate:prod`.

## Production checklist

Before deploying:

- Set strong, unique values for `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET`
- Use a managed PostgreSQL instance rather than the bundled container
- Configure a real SMTP provider in place of Mailpit
- Place the web and API behind HTTPS
- Configure Stripe Checkout (`STRIPE_SECRET_KEY`, webhook endpoint, and HTTPS success/cancel URLs). Do not collect raw card numbers in this service.
- Configure `APP_URL` with every trusted web origin, set `TRUST_PROXY=true` only behind a trusted proxy, and use a shared API-gateway or Redis rate limit before running multiple API replicas.
- Monitor `/health` for liveness and `/ready` for database readiness. The API emits JSON request logs and shuts down gracefully on `SIGTERM`/`SIGINT`.
- Replace data-URL image storage with object storage (for example S3)

## License

GNU General Public License v3.0. See `LICENSE` for the full text.
