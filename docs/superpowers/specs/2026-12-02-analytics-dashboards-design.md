# Owner & Authority Analytics Dashboards — Design Spec

**Date:** 2026-12-02  
**Project:** Mahbub Food Delivery (`apps/api`, `apps/web`)  
**Status:** Draft for review

---

## 1. Goal

Provide real-time operational and financial analytics for two roles:

1. **Restaurant Owners** — A dedicated **Analytics** tab inside `RestaurantDashboard`, scoped to the currently selected managed restaurant.
2. **Authority Administrators** — A **Platform Analytics** overview tab inside a reorganized, tabbed Authority workspace (`/authority/riders`), covering GMV, orders, restaurant leaderboard, rider operations & payout liability, and support desk health.

Both dashboards support date presets (`7d`, `30d`, `90d`, `all`), previous-period percentage deltas, interactive zero-dependency SVG charts, and authenticated RFC-4180 CSV export.

---

## 2. Canonical Metric Definitions

All order analytics share the same order eligibility rule already used by the kitchen and order-expiry flows:

- **Eligible orders:** `(payment_method <> 'STRIPE' OR payment_status = 'PAID')`. Unpaid Stripe checkout drafts are excluded from revenue, funnel, and AOV so abandoned payment attempts never skew metrics.
- **Gross revenue (Owner) / Platform GMV (Authority):** `SUM(total_cents)` across eligible orders with `status <> 'CANCELLED'`.
- **Delivered revenue / Delivered GMV:** `SUM(total_cents)` across eligible orders with `status = 'DELIVERED'`.
- **Average order value (AOV):** `ROUND(grossRevenueCents / nonCancelledEligibleOrders)` (or `0` when count is `0`).
- **Completion rate (%):** `ROUND(deliveredOrders * 1000.0 / eligibleOrders) / 10` (1 decimal place; `0` when `eligibleOrders === 0`).
- **Cancellation rate (%):** `ROUND(cancelledOrders * 1000.0 / eligibleOrders) / 10` (1 decimal place; `0` when `eligibleOrders === 0`).
- **Average kitchen prep time (minutes):** Average elapsed minutes from the earliest `CONFIRMED` event (falling back to `orders.created_at` if no `CONFIRMED` event exists) to the earliest `READY` event in `order_status_events`, for eligible non-cancelled orders in the window that reached `READY`. `null` when no qualifying orders exist.
- **Average delivery time (minutes):** Average elapsed minutes from the earliest `PICKED_UP` event to the earliest `DELIVERED` event in `order_status_events`, for eligible orders in the window that reached `DELIVERED`. `null` when no qualifying orders exist.
- **Average support resolution time (hours):** Average elapsed hours from `support_tickets.created_at` to `support_tickets.resolved_at` for tickets resolved within the selected window (or all resolved tickets for `all`). `null` when none exist.

### Date Windows & Previous-Period Deltas

Query parameter: `range` ∈ `'7d' | '30d' | '90d' | 'all'` (defaults to `'30d'`).

- **`7d` / `30d` / `90d` (N days):**
  - Current window: UTC calendar-day boundaries covering the last `N` days ending today inclusive (`[todayUTC - (N - 1) days 00:00:00Z, now]`).
  - Previous comparison window: the immediately preceding `N` full UTC days (`[todayUTC - (2N - 1) days 00:00:00Z, todayUTC - (N - 1) days 00:00:00Z)`).
  - Time series is bucketed daily (`YYYY-MM-DD`, UTC) and zero-filled for every day in the window so charts render continuous timelines without missing-date distortion.
  - Percentage delta formula:
    - If `previous === 0` and `current === 0`: `deltaPercent = 0`.
    - If `previous === 0` and `current > 0`: `deltaPercent = null` (UI displays `"New"`).
    - Otherwise: `Math.round(((current - previous) / previous) * 1000) / 10` (1 decimal place).
    - For duration metrics where `current === null` or `previous === null`: `deltaPercent = null`.
- **`all`:**
  - Unbounded start (`created_at` up to `now`), `previousPeriod = null` (all `deltaPercent = null`).
  - Time series is bucketed by day if the observed span is ≤ 90 days, otherwise by ISO week (`YYYY-MM-DD` Monday start) up to 540 days, otherwise by month (`YYYY-MM-01`).

---

## 3. Database Indexes (`apps/api/src/db/schema.sql`)

Add two idempotent indexes to keep live aggregations fast without modifying existing columns or data:

```sql
CREATE INDEX IF NOT EXISTS orders_created_at_idx ON orders(created_at DESC);
CREATE INDEX IF NOT EXISTS order_status_events_status_time_idx ON order_status_events(order_id, status, created_at);
```

---

## 4. Backend Architecture (`apps/api/src/analytics.ts` + thin wiring in `apps/api/src/routes.ts`)

To avoid further bloating `apps/api/src/routes.ts`, all analytics domain logic lives in a dedicated module `apps/api/src/analytics.ts`:

### Pure, Unit-Testable Helpers

- `analyticsRangeSchema`: Zod schema validating `'7d' | '30d' | '90d' | 'all'` (default `'30d'`).
- `resolveAnalyticsWindow(range, now?)`: returns `{ range, days, currentStart, currentEnd, previousStart, previousEnd }`.
- `calculateDeltaPercent(current, previous)`: handles zero/null edge cases cleanly with 1-decimal rounding.
- `fillDailySeries(rows, startDate, endDate, emptyFactory)`: guarantees continuous zero-filled daily buckets.
- `toCsvCell(value)` & `buildCsv(headers, rows)`: RFC-4180 compliant quoting + spreadsheet formula-injection neutralization (prefixes leading `=`, `+`, `-`, `@`, `\t`, `\r` with `'`).
- `formatOwnerAnalyticsCsv(data)` & `formatAdminAnalyticsCsv(data)`: produces clean, multi-section UTF-8 CSV exports.

### Database Query Functions

- `getOwnerAnalytics(pool, restaurantId, range)`: runs parallel parameterized SQL queries scoped strictly to `restaurant_id = $1`.
- `getAdminAnalytics(pool, range)`: runs parallel parameterized SQL queries across the entire platform.

### HTTP Endpoints (mounted in `apps/api/src/routes.ts`)

1. **`GET /api/owner/analytics?restaurantId=<uuid>&range=7d|30d|90d|all`**
   - Auth: `auth` middleware + `ownedRestaurantId(req.userId!, restaurantId)` (if `restaurantId` is omitted, falls back to the owner's first managed restaurant). Returns `404` if the owner does not manage a matching restaurant.
   - Response JSON:
     ```ts
     {
       range: '7d' | '30d' | '90d' | 'all',
       generatedAt: string,
       restaurant: { id: string, name: string, city: string, status: 'OPEN' | 'BUSY' | 'CLOSED' },
       kpis: {
         grossRevenueCents: { value: number, previous: number | null, deltaPercent: number | null },
         deliveredRevenueCents: { value: number, previous: number | null, deltaPercent: number | null },
         eligibleOrders: { value: number, previous: number | null, deltaPercent: number | null },
         averageOrderValueCents: { value: number, previous: number | null, deltaPercent: number | null },
         completionRatePercent: { value: number, previous: number | null, deltaPercent: number | null },
         cancellationRatePercent: { value: number, previous: number | null, deltaPercent: number | null },
         avgPrepMinutes: { value: number | null, previous: number | null, deltaPercent: number | null },
         totalDiscountCents: { value: number, previous: number | null, deltaPercent: number | null },
       },
       reviews: { averageRating: number | null, reviewCount: number },
       series: Array<{ bucket: string, revenueCents: number, deliveredRevenueCents: number, orderCount: number, cancelledCount: number }>,
       statusFunnel: Array<{ status: OrderStatus, count: number }>,
       paymentBreakdown: Array<{ method: 'CASH' | 'STRIPE', orderCount: number, revenueCents: number }>,
       topItems: Array<{ menuItemId: string | null, itemName: string, quantitySold: number, revenueCents: number }>,
       couponImpact: { ordersWithCoupon: number, totalDiscountCents: number, topCoupons: Array<{ code: string, uses: number, discountCents: number }> },
     }
     ```

2. **`GET /api/owner/analytics/export?restaurantId=<uuid>&range=7d|30d|90d|all`**
   - Same ownership check.
   - Responds with `Content-Type: text/csv; charset=utf-8` and `Content-Disposition: attachment; filename="mahbub-owner-analytics-<range>.csv"`.

3. **`GET /api/admin/analytics?range=7d|30d|90d|all`**
   - Auth: `auth` middleware + `isAdmin(req.userId!)`. Returns `403` otherwise.
   - Response JSON:
     ```ts
     {
       range: '7d' | '30d' | '90d' | 'all',
       generatedAt: string,
       kpis: {
         gmvCents: { value: number, previous: number | null, deltaPercent: number | null },
         deliveredGmvCents: { value: number, previous: number | null, deltaPercent: number | null },
         eligibleOrders: { value: number, previous: number | null, deltaPercent: number | null },
         averageOrderValueCents: { value: number, previous: number | null, deltaPercent: number | null },
         completionRatePercent: { value: number, previous: number | null, deltaPercent: number | null },
         cancellationRatePercent: { value: number, previous: number | null, deltaPercent: number | null },
         avgDeliveryMinutes: { value: number | null, previous: number | null, deltaPercent: number | null },
         activeRestaurants: { value: number, previous: number | null, deltaPercent: number | null },
         unpaidStripeAbandoned: number,
       },
       series: Array<{ bucket: string, gmvCents: number, orderCount: number, riderEarningsCents: number }>,
       statusFunnel: Array<{ status: OrderStatus, count: number }>,
       paymentBreakdown: Array<{ method: 'CASH' | 'STRIPE', orderCount: number, revenueCents: number }>,
       restaurantLeaderboard: Array<{
         restaurantId: string,
         restaurantName: string,
         city: string,
         orderCount: number,
         deliveredCount: number,
         completionRatePercent: number,
         gmvCents: number,
         averageRating: number | null,
       }>,
       riderOps: {
         verificationCounts: Record<'DRAFT' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED', number>,
         availabilityCounts: Record<'OFFLINE' | 'ONLINE' | 'ON_DELIVERY', number>,
         payoutLiabilityCents: { pendingCents: number, approvedCents: number, paidCents: number, voidCents: number },
       },
       supportHealth: {
         statusCounts: Record<'OPEN' | 'IN_PROGRESS' | 'RESOLVED' | 'CLOSED', number>,
         avgResolutionHours: number | null,
       },
     }
     ```

4. **`GET /api/admin/analytics/export?range=7d|30d|90d|all`**
   - Same admin check.
   - Responds with `Content-Type: text/csv; charset=utf-8` and `Content-Disposition: attachment; filename="mahbub-platform-analytics-<range>.csv"`.

---

## 5. Frontend Architecture (`apps/web/src/analytics.tsx` + wiring in `apps/web/src/main.tsx` & `apps/web/src/api.ts`)

### Authenticated Binary/CSV Download Helper (`apps/web/src/api.ts`)

Add `downloadAuthenticatedCsv(path: string, fallbackFilename: string): Promise<void>` in `apps/web/src/api.ts`:

- Sends `Authorization: Bearer <accessToken>` header.
- Throws a parsed error message if `!response.ok`.
- Reads `Content-Disposition` filename (falling back to `fallbackFilename`), creates a temporary `Blob` URL, triggers browser download, and revokes the URL cleanly.

### Dedicated Analytics UI Module (`apps/web/src/analytics.tsx`)

Exports two self-contained panels plus internal zero-dependency SVG chart primitives styled in Mahbub’s palette (`brand` emerald `#1e6b4d`, `ink`, `cream`, `sage`) with `tabular-nums`:

- **Reusable primitives:**
  - `RangeToolbar`: segmented preset buttons (`7d`, `30d`, `90d`, `All`), Refresh button, Export CSV button (with busy state and inline export error reporting).
  - `KpiCard`: formatted value, subtitle, optional previous-period trend pill (`+12.4%`, `-4.2%`, `New`, `0%`), with `invertTrend` flag for metrics where lower is better (cancellation rate, prep/delivery minutes).
  - `TimelineChart`: responsive SVG area + column chart with `Revenue (RM)` / `Orders` metric switch, horizontal gridlines, sparse date axis ticks, and hover + keyboard-focusable hit targets displaying a clean summary readout for the focused date bucket.
  - `OrderFunnelChart`: proportional horizontal bars across all 7 `order_status` states with counts and share percentages.
  - `PaymentSplitBar`: stacked Stripe vs Cash proportional bar with counts, share %, and RM totals.
  - `AnalyticsSkeleton` & `AnalyticsEmptyState`: graceful loading shimmer and empty-period messaging.

- **`OwnerAnalyticsPanel({ restaurantId })`:**
  - Fetches `/owner/analytics?restaurantId=...&range=...` with an `AbortController` / request sequence guard so rapid preset or restaurant switches never apply stale responses.
  - Sections: KPI grid (Gross Revenue, Delivered Revenue, Orders, AOV, Completion Rate, Avg Prep Time), Interactive Revenue/Orders Timeline, Order Funnel + Payment Split, Top 10 Menu Items (ranked bars with units & RM), Coupon & Discount Impact + Customer Rating cards.

- **`AuthorityAnalyticsPanel()`:**
  - Fetches `/admin/analytics?range=...` with race-safe request cancellation.
  - Sections: KPI grid (Platform GMV, Delivered GMV, Orders, AOV, Completion Rate, Avg Delivery Time, Active Restaurants, Open Support Cases), Interactive GMV/Orders Timeline (plus Rider Earnings readout), Order Funnel + Payment Split, Top 10 Restaurant Leaderboard table, Rider Operations & Payout Liability snapshot, Support Desk Health card.

### Workspace Navigation Updates (`apps/web/src/main.tsx`)

1. **`RestaurantDashboard`:**
   - Extend `workspace` state from `'profile' | 'menu' | 'orders'` to `'profile' | 'menu' | 'orders' | 'analytics'`.
   - Add **Analytics** tab button to the existing workspace nav bar.
   - Preserve the currently selected workspace tab (such as `analytics`, `orders`, or `menu`) when switching between existing managed restaurants; keep resetting to `profile` only when clicking `+ New restaurant`.
   - Render `<OwnerAnalyticsPanel restaurantId={restaurant.id} />` (or the same empty-restaurant guard card if no restaurant is claimed/created yet).
2. **`RiderAuthorityPage`:**
   - Add top tab navigation matching `RestaurantDashboard`:
     - **Analytics** (`'analytics'`, default) → `<AuthorityAnalyticsPanel />`
     - **Rider verification** (`'verification'`) → existing rider verification queue + document preview modal
     - **Rider payouts** (`'payouts'`) → existing `<AuthorityRiderPayoutPanel />`
     - **Support desk** (`'support'`) → existing `<AuthoritySupportPanel />`
   - Keep `/authority/riders` route, authority header, and all existing verification/payout/support behaviors intact.

---

## 6. Testing & Verification Plan

1. **API Unit Tests (`apps/api/src/analytics.test.ts`):**
   - `analyticsRangeSchema` parsing (defaults, valid presets, invalid rejection).
   - `resolveAnalyticsWindow` for `7d`, `30d`, `90d`, `all` (exact day spans and non-overlapping previous windows).
   - `calculateDeltaPercent` for positive growth, decline, zero-to-positive (`null`), zero-to-zero (`0`), and `null` inputs.
   - `fillDailySeries` zero-filling gaps cleanly in chronological order.
   - `toCsvCell` and `buildCsv` RFC-4180 quoting (commas, quotes, newlines) and spreadsheet formula-injection neutralization (`=`, `+`, `-`, `@`, `\t`).
   - `formatOwnerAnalyticsCsv` and `formatAdminAnalyticsCsv` output structure verification.
2. **Build & Type Safety:**
   - `npm run test` (all Vitest suites pass).
   - `npm run build` (both `apps/api` `tsc` and `apps/web` `tsc --noEmit && vite build` pass cleanly).
3. **Database Migration & Live Smoke Check:**
   - Verify `schema.sql` index additions apply cleanly idempotently via `npm run db:migrate` (if Postgres is reachable) or validate SQL syntax.
   - Verify rendered UI and API endpoints live if the local dev servers are running.
