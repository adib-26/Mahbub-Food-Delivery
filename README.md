# Mahbub Food Delivery — Customer, Restaurant & Rider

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
- Payment-method references only — provider token, brand, and last four digits; never raw card data
- Reviews restricted to delivered orders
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
- Vonage credentials stay in the local `.env` file, which is gitignored and is never committed. `.env.example` only has empty placeholders.

## Database schema

Defined in `apps/api/src/db/schema.sql`:

| Area | Tables |
|------|--------|
| Auth / users | `users`, `auth_tokens` |
| Customer | `addresses`, `favorites`, `payment_methods`, `reviews`, `loyalty_ledger`, `loyalty_reward_coupons` |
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
GET    /api/coupons?restaurantId=
GET    /api/payment-methods
POST   /api/payment-methods
DELETE /api/payment-methods/:id
PATCH  /api/payment-methods/:id/default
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

Order placement, restaurant acceptance, rider pickup, and delivery create notification events for the customer. Email deliveries are sent through Mailpit/SMTP. WhatsApp deliveries use the Vonage Messages API sandbox; provider message IDs are stored in the delivery history. The notification center polls for new events every 30 seconds and exposes delivery-channel preferences for email, WhatsApp, push, and real-time updates.

### Customer menu and checkout (bearer access token)

```
GET  /api/restaurants
GET  /api/restaurants/:id/menu
GET  /api/coupons?restaurantId=
POST /api/orders
```

`POST /api/orders` accepts menu item IDs, quantities, selected variation/add-on IDs, a saved `addressId`, and an optional `couponCode`. It does **not** accept a customer-supplied total or unit price. Coupons may be platform-wide, restaurant-specific, or a customer-owned RM2 loyalty reward. Each loyalty reward is unlocked at a 60-point milestone, works at any restaurant, and is redeemed only once.

### Restaurant owner (bearer access token, `RESTAURANT` role)

```
GET    /api/owner/restaurants
GET    /api/owner/restaurant
POST   /api/owner/restaurant
PUT    /api/owner/restaurant
POST   /api/owner/restaurant/:id/claim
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
GET  /api/rider/orders/available
GET  /api/rider/orders/active
POST /api/rider/orders/:id/pickup
POST /api/rider/orders/:id/deliver
```

Pickup is limited to `READY` orders with no rider yet. Delivery credits loyalty (1 point per RM 1) once, using a unique ledger index per delivered order. Every newly reached 60-point milestone creates a personal RM2 reward coupon without deducting points.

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
- Connect payment methods through Stripe/Adyen tokenization rather than accepting card numbers in this service
- Replace data-URL image storage with object storage (for example S3)

## License

GNU General Public License v3.0. See `LICENSE` for the full text.
