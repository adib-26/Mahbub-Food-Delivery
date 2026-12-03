# Owner & Authority Analytics Dashboards Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add real-time Owner and Authority analytics dashboards with date presets (`7d`, `30d`, `90d`, `all`), previous-period percentage trends, interactive zero-dependency SVG charts, authenticated CSV export, and a clean tabbed Authority workspace.

**Architecture:** Keep analytics domain logic, PostgreSQL CTE aggregations, and RFC-4180 CSV formatting in a dedicated backend module (`apps/api/src/analytics.ts`) exposed through four thin routes in `apps/api/src/routes.ts`. Put both dashboards and reusable accessible SVG chart primitives in a dedicated frontend module (`apps/web/src/analytics.tsx`) wired into `RestaurantDashboard` and a tabbed `RiderAuthorityPage` inside `apps/web/src/main.tsx`.

**Tech Stack:** TypeScript, Express, PostgreSQL (`pg`), Zod, Vitest, React 18, Tailwind CSS 3, Vite 6.

## Global Constraints

- Eligible orders MUST exclude unpaid Stripe drafts: `(payment_method <> 'STRIPE' OR payment_status = 'PAID')`.
- Gross revenue / GMV counts eligible orders with `status <> 'CANCELLED'`; delivered revenue / GMV counts eligible orders with `status = 'DELIVERED'`.
- Date presets are strictly `'7d' | '30d' | '90d' | 'all'` (default `'30d'`); UTC calendar-day boundaries for daily series with zero-filled gaps; `deltaPercent = null` when `previous === 0 && current > 0` or either duration is `null`; `deltaPercent = 0` when both `previous === 0 && current === 0`.
- CSV cells MUST follow RFC-4180 quoting and neutralize spreadsheet formula injection by prefixing leading `=`, `+`, `-`, `@`, `\t`, or `\r` with `'`.
- Zero new third-party charting dependencies — use bespoke, accessible SVG charts styled in Mahbub's existing Tailwind tokens (`brand`, `ink`, `cream`, `sage`) with `tabular-nums`.
- Do NOT touch or revert pre-existing uncommitted files in `apps/api/` (`package.json`, `auth.ts`, `server.ts`, `tsconfig.json`, `auth.test.ts`); stage only analytics files in commits.
- Tabs MUST stay on a single horizontal row (`overflow-x-auto`), include `role="tablist"` / `role="tab"` / `aria-selected` / `role="tabpanel"`, support Left/Right/Home/End keyboard navigation, and show a non-color-only active border indicator (WCAG 1.4.1 / forced-colors safe).
- Data tables MUST use semantic `<table>`, `<thead>`, `<tbody>`, `<th scope="col">`, `<th scope="row">`, wrapped in a keyboard-scrollable `tabIndex={0} role="region"` container.

---

### Task 1: Add Analytics Database Indexes

**Files:**

- Modify: `apps/api/src/db/schema.sql:176-182`
- Modify: `apps/api/src/db/schema.sql:359-362`

**Interfaces:**

- Consumes: Existing `orders(created_at)` and `order_status_events(order_id, status, created_at)` tables in `apps/api/src/db/schema.sql`.
- Produces: Idempotent indexes `orders_created_at_idx` and `order_status_events_status_time_idx` used by analytics aggregations.

- [ ] **Step 1: Add `orders_created_at_idx` after `orders_dispatch_ready_idx` in `apps/api/src/db/schema.sql`**

Edit `apps/api/src/db/schema.sql` right after line 181 (`WHERE status='READY' AND rider_user_id IS NULL;`):

```sql
CREATE INDEX IF NOT EXISTS orders_created_at_idx ON orders(created_at DESC);
```

- [ ] **Step 2: Add `order_status_events_status_time_idx` after `order_status_events_order_idx` in `apps/api/src/db/schema.sql`**

Edit `apps/api/src/db/schema.sql` right after line 360 (`CREATE INDEX IF NOT EXISTS order_status_events_order_idx ON order_status_events(order_id, created_at);`):

```sql
CREATE INDEX IF NOT EXISTS order_status_events_status_time_idx ON order_status_events(order_id, status, created_at);
```

- [ ] **Step 3: Verify schema file syntax & idempotency**

Run: `git diff apps/api/src/db/schema.sql`
Expected: Only the two `CREATE INDEX IF NOT EXISTS` lines added.

- [ ] **Step 4: Commit Task 1**

```bash
git add apps/api/src/db/schema.sql
git commit -m "db: add indexes for order and status-event analytics queries" -- apps/api/src/db/schema.sql
```

---

### Task 2: Analytics Pure Helpers, Window Math, Trend Math & CSV Formatter (TDD)

**Files:**

- Create: `apps/api/src/analytics.test.ts`
- Create: `apps/api/src/analytics.ts`

**Interfaces:**

- Consumes: `zod` (`z`).
- Produces (exported from `apps/api/src/analytics.ts`):
  - Types: `AnalyticsRange`, `OrderStatus`, `KpiMetric`, `NullableKpiMetric`, `OwnerAnalytics`, `AdminAnalytics`, `AnalyticsWindow`, `Queryable`.
  - Constants: `ORDER_STATUSES`.
  - Schemas/functions:
    - `analyticsRangeSchema: z.ZodDefault<z.ZodEnum<['7d', '30d', '90d', 'all']>>`
    - `resolveAnalyticsWindow(range: AnalyticsRange, now?: Date): AnalyticsWindow`
    - `calculateDeltaPercent(current: number | null, previous: number | null): number | null`
    - `fillDailySeries<T extends { bucket: string }>(rows: T[], startDate: Date, endDate: Date, createEmpty: (bucket: string) => T): T[]`
    - `toCsvCell(value: string | number | boolean | null | undefined): string`
    - `buildCsv(headers: string[], rows: Array<Array<string | number | boolean | null | undefined>>): string`
    - `formatOwnerAnalyticsCsv(data: OwnerAnalytics): string`
    - `formatAdminAnalyticsCsv(data: AdminAnalytics): string`

- [ ] **Step 1: Write failing unit tests in `apps/api/src/analytics.test.ts`**

Create `apps/api/src/analytics.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import {
  analyticsRangeSchema,
  buildCsv,
  calculateDeltaPercent,
  fillDailySeries,
  formatAdminAnalyticsCsv,
  formatOwnerAnalyticsCsv,
  resolveAnalyticsWindow,
  toCsvCell,
  type AdminAnalytics,
  type OwnerAnalytics,
} from './analytics';

describe('analyticsRangeSchema', () => {
  it('defaults omitted range to 30d and accepts valid presets', () => {
    expect(analyticsRangeSchema.parse(undefined)).toBe('30d');
    expect(analyticsRangeSchema.parse('7d')).toBe('7d');
    expect(analyticsRangeSchema.parse('90d')).toBe('90d');
    expect(analyticsRangeSchema.parse('all')).toBe('all');
  });

  it('rejects unsupported range presets', () => {
    expect(() => analyticsRangeSchema.parse('14d')).toThrow();
    expect(() => analyticsRangeSchema.parse('1y')).toThrow();
  });
});

describe('resolveAnalyticsWindow', () => {
  const fixedNow = new Date('2026-12-02T14:30:00.000Z');

  it('computes non-overlapping UTC calendar-day windows for 7d', () => {
    const window = resolveAnalyticsWindow('7d', fixedNow);
    expect(window.days).toBe(7);
    expect(window.currentStart?.toISOString()).toBe('2026-11-26T00:00:00.000Z');
    expect(window.currentEnd.toISOString()).toBe('2026-12-02T14:30:00.000Z');
    expect(window.previousStart?.toISOString()).toBe('2026-11-19T00:00:00.000Z');
    expect(window.previousEnd?.toISOString()).toBe('2026-11-26T00:00:00.000Z');
  });

  it('returns unbounded start and null comparison window for all', () => {
    const window = resolveAnalyticsWindow('all', fixedNow);
    expect(window.days).toBeNull();
    expect(window.currentStart).toBeNull();
    expect(window.previousStart).toBeNull();
    expect(window.previousEnd).toBeNull();
  });
});

describe('calculateDeltaPercent', () => {
  it('computes 1-decimal percentage changes cleanly', () => {
    expect(calculateDeltaPercent(125, 100)).toBe(25);
    expect(calculateDeltaPercent(75, 100)).toBe(-25);
    expect(calculateDeltaPercent(100, 300)).toBe(-66.7);
  });

  it('handles zero and null baselines safely without NaN or Infinity', () => {
    expect(calculateDeltaPercent(0, 0)).toBe(0);
    expect(calculateDeltaPercent(50, 0)).toBeNull();
    expect(calculateDeltaPercent(null, 20)).toBeNull();
    expect(calculateDeltaPercent(20, null)).toBeNull();
  });
});

describe('fillDailySeries', () => {
  it('zero-fills missing UTC dates in chronological order', () => {
    const filled = fillDailySeries(
      [
        { bucket: '2026-11-30', revenueCents: 1500, orderCount: 1 },
        { bucket: '2026-12-02', revenueCents: 3200, orderCount: 2 },
      ],
      new Date('2026-11-30T00:00:00.000Z'),
      new Date('2026-12-02T12:00:00.000Z'),
      (bucket) => ({ bucket, revenueCents: 0, orderCount: 0 }),
    );

    expect(filled).toEqual([
      { bucket: '2026-11-30', revenueCents: 1500, orderCount: 1 },
      { bucket: '2026-12-01', revenueCents: 0, orderCount: 0 },
      { bucket: '2026-12-02', revenueCents: 3200, orderCount: 2 },
    ]);
  });
});

describe('CSV serialization and formula-injection defense', () => {
  it('escapes RFC-4180 special characters and neutralizes formula prefixes', () => {
    expect(toCsvCell('Mahbub Bistro')).toBe('Mahbub Bistro');
    expect(toCsvCell('Nasi Lemak, "Special"')).toBe('"Nasi Lemak, ""Special"""');
    expect(toCsvCell('=SUM(A1:A5)')).toBe("'=SUM(A1:A5)");
    expect(toCsvCell('+1234')).toBe("'+1234");
    expect(toCsvCell('-cmd')).toBe("'-cmd");
    expect(toCsvCell('@evil')).toBe("'@evil");
    expect(toCsvCell(-15.5)).toBe('-15.5');
    expect(toCsvCell(null)).toBe('');
  });

  it('builds CRLF CSV tables and exports owner and admin payloads', () => {
    expect(buildCsv(['Name', 'Value'], [['A, B', 10]])).toBe('Name,Value\r\n"A, B",10');

    const ownerPayload: OwnerAnalytics = {
      range: '7d',
      generatedAt: '2026-12-02T14:30:00.000Z',
      restaurant: {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'Mahbub Bistro',
        city: 'Kuala Lumpur',
        status: 'OPEN',
      },
      kpis: {
        grossRevenueCents: { value: 4500, previous: 3000, deltaPercent: 50 },
        deliveredRevenueCents: { value: 4500, previous: 3000, deltaPercent: 50 },
        eligibleOrders: { value: 3, previous: 2, deltaPercent: 50 },
        averageOrderValueCents: { value: 1500, previous: 1500, deltaPercent: 0 },
        completionRatePercent: { value: 100, previous: 100, deltaPercent: 0 },
        cancellationRatePercent: { value: 0, previous: 0, deltaPercent: 0 },
        avgPrepMinutes: { value: 14.5, previous: 16, deltaPercent: -9.4 },
        totalDiscountCents: { value: 200, previous: 0, deltaPercent: null },
      },
      reviews: { averageRating: 4.8, reviewCount: 5 },
      series: [
        { bucket: '2026-12-02', revenueCents: 4500, deliveredRevenueCents: 4500, orderCount: 3, cancelledCount: 0 },
      ],
      statusFunnel: [{ status: 'DELIVERED', count: 3 }],
      paymentBreakdown: [{ method: 'STRIPE', orderCount: 3, revenueCents: 4500 }],
      topItems: [{ menuItemId: null, itemName: '=Nasi Lemak', quantitySold: 3, revenueCents: 4500 }],
      couponImpact: {
        ordersWithCoupon: 1,
        totalDiscountCents: 200,
        topCoupons: [{ code: 'WELCOME10', uses: 1, discountCents: 200 }],
      },
    };
    const ownerCsv = formatOwnerAnalyticsCsv(ownerPayload);
    expect(ownerCsv).toContain('Mahbub Bistro');
    expect(ownerCsv).toContain("'=Nasi Lemak");
    expect(ownerCsv).toContain('2026-12-02,45.00,45.00,3,0');

    const adminPayload: AdminAnalytics = {
      range: '30d',
      generatedAt: '2026-12-02T14:30:00.000Z',
      kpis: {
        gmvCents: { value: 12000, previous: 10000, deltaPercent: 20 },
        deliveredGmvCents: { value: 10000, previous: 9000, deltaPercent: 11.1 },
        eligibleOrders: { value: 8, previous: 6, deltaPercent: 33.3 },
        averageOrderValueCents: { value: 1500, previous: 1667, deltaPercent: -10 },
        completionRatePercent: { value: 87.5, previous: 83.3, deltaPercent: 5 },
        cancellationRatePercent: { value: 0, previous: 0, deltaPercent: 0 },
        avgDeliveryMinutes: { value: 18.2, previous: 20, deltaPercent: -9 },
        activeRestaurants: { value: 2, previous: 1, deltaPercent: 100 },
        unpaidStripeAbandoned: 1,
      },
      series: [{ bucket: '2026-12-02', gmvCents: 12000, orderCount: 8, riderEarningsCents: 1800 }],
      statusFunnel: [{ status: 'DELIVERED', count: 7 }],
      paymentBreakdown: [{ method: 'CASH', orderCount: 8, revenueCents: 12000 }],
      restaurantLeaderboard: [
        {
          restaurantId: '11111111-1111-4111-8111-111111111111',
          restaurantName: 'Mahbub Bistro',
          city: 'Kuala Lumpur',
          orderCount: 8,
          deliveredCount: 7,
          completionRatePercent: 87.5,
          gmvCents: 12000,
          averageRating: 4.9,
        },
      ],
      riderOps: {
        verificationCounts: { DRAFT: 1, PENDING: 2, APPROVED: 3, REJECTED: 0, SUSPENDED: 0 },
        availabilityCounts: { OFFLINE: 2, ONLINE: 1, ON_DELIVERY: 0 },
        payoutLiabilityCents: { pendingCents: 900, approvedCents: 400, paidCents: 500, voidCents: 0 },
      },
      supportHealth: {
        statusCounts: { OPEN: 2, IN_PROGRESS: 1, RESOLVED: 4, CLOSED: 1 },
        avgResolutionHours: 3.5,
      },
    };
    const adminCsv = formatAdminAnalyticsCsv(adminPayload);
    expect(adminCsv).toContain('2026-12-02,120.00,8,18.00');
    expect(adminCsv).toContain('Mahbub Bistro,Kuala Lumpur,8,7,87.5%,120.00,4.9');
  });
});
```

- [ ] **Step 2: Run tests to verify RED**

Run: `npm run test -w apps/api`
Expected: FAIL because `./analytics` module does not exist yet.

- [ ] **Step 3: Implement pure helpers, types, and CSV formatters in `apps/api/src/analytics.ts`**

Create `apps/api/src/analytics.ts` with all exported types, constants, window/delta/series helpers, and CSV formatters (and stub/prepare `Queryable` type for Task 3):

```ts
import { z } from 'zod';

export type AnalyticsRange = '7d' | '30d' | '90d' | 'all';

export const analyticsRangeSchema = z.enum(['7d', '30d', '90d', 'all']).default('30d');

export const ORDER_STATUSES = [
  'PENDING',
  'CONFIRMED',
  'PREPARING',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type PaymentMethod = 'CASH' | 'STRIPE';
export type RiderVerificationStatus = 'DRAFT' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
export type RiderAvailabilityStatus = 'OFFLINE' | 'ONLINE' | 'ON_DELIVERY';
export type SupportTicketStatus = 'OPEN' | 'IN_PROGRESS' | 'RESOLVED' | 'CLOSED';

export type KpiMetric = {
  value: number;
  previous: number | null;
  deltaPercent: number | null;
};

export type NullableKpiMetric = {
  value: number | null;
  previous: number | null;
  deltaPercent: number | null;
};

export type OwnerAnalytics = {
  range: AnalyticsRange;
  generatedAt: string;
  restaurant: {
    id: string;
    name: string;
    city: string;
    status: 'OPEN' | 'BUSY' | 'CLOSED';
  };
  kpis: {
    grossRevenueCents: KpiMetric;
    deliveredRevenueCents: KpiMetric;
    eligibleOrders: KpiMetric;
    averageOrderValueCents: KpiMetric;
    completionRatePercent: KpiMetric;
    cancellationRatePercent: KpiMetric;
    avgPrepMinutes: NullableKpiMetric;
    totalDiscountCents: KpiMetric;
  };
  reviews: {
    averageRating: number | null;
    reviewCount: number;
  };
  series: Array<{
    bucket: string;
    revenueCents: number;
    deliveredRevenueCents: number;
    orderCount: number;
    cancelledCount: number;
  }>;
  statusFunnel: Array<{ status: OrderStatus; count: number }>;
  paymentBreakdown: Array<{ method: PaymentMethod; orderCount: number; revenueCents: number }>;
  topItems: Array<{
    menuItemId: string | null;
    itemName: string;
    quantitySold: number;
    revenueCents: number;
  }>;
  couponImpact: {
    ordersWithCoupon: number;
    totalDiscountCents: number;
    topCoupons: Array<{ code: string; uses: number; discountCents: number }>;
  };
};

export type AdminAnalytics = {
  range: AnalyticsRange;
  generatedAt: string;
  kpis: {
    gmvCents: KpiMetric;
    deliveredGmvCents: KpiMetric;
    eligibleOrders: KpiMetric;
    averageOrderValueCents: KpiMetric;
    completionRatePercent: KpiMetric;
    cancellationRatePercent: KpiMetric;
    avgDeliveryMinutes: NullableKpiMetric;
    activeRestaurants: KpiMetric;
    unpaidStripeAbandoned: number;
  };
  series: Array<{
    bucket: string;
    gmvCents: number;
    orderCount: number;
    riderEarningsCents: number;
  }>;
  statusFunnel: Array<{ status: OrderStatus; count: number }>;
  paymentBreakdown: Array<{ method: PaymentMethod; orderCount: number; revenueCents: number }>;
  restaurantLeaderboard: Array<{
    restaurantId: string;
    restaurantName: string;
    city: string;
    orderCount: number;
    deliveredCount: number;
    completionRatePercent: number;
    gmvCents: number;
    averageRating: number | null;
  }>;
  riderOps: {
    verificationCounts: Record<RiderVerificationStatus, number>;
    availabilityCounts: Record<RiderAvailabilityStatus, number>;
    payoutLiabilityCents: {
      pendingCents: number;
      approvedCents: number;
      paidCents: number;
      voidCents: number;
    };
  };
  supportHealth: {
    statusCounts: Record<SupportTicketStatus, number>;
    avgResolutionHours: number | null;
  };
};

export type AnalyticsWindow = {
  range: AnalyticsRange;
  days: number | null;
  currentStart: Date | null;
  currentEnd: Date;
  previousStart: Date | null;
  previousEnd: Date | null;
};

export type Queryable = {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[] }>;
};

const RANGE_DAYS: Record<Exclude<AnalyticsRange, 'all'>, number> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
};

const DAY_MS = 24 * 60 * 60 * 1000;

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export function formatUtcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function resolveAnalyticsWindow(range: AnalyticsRange, now: Date = new Date()): AnalyticsWindow {
  const currentEnd = new Date(now.getTime());
  if (range === 'all') {
    return {
      range,
      days: null,
      currentStart: null,
      currentEnd,
      previousStart: null,
      previousEnd: null,
    };
  }
  const days = RANGE_DAYS[range];
  const todayUtc = startOfUtcDay(currentEnd);
  const currentStart = new Date(todayUtc.getTime() - (days - 1) * DAY_MS);
  const previousEnd = new Date(currentStart.getTime());
  const previousStart = new Date(currentStart.getTime() - days * DAY_MS);
  return { range, days, currentStart, currentEnd, previousStart, previousEnd };
}

export function calculateDeltaPercent(current: number | null, previous: number | null): number | null {
  if (current === null || previous === null) return null;
  if (previous === 0) return current === 0 ? 0 : null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

export function fillDailySeries<T extends { bucket: string }>(
  rows: T[],
  startDate: Date,
  endDate: Date,
  createEmpty: (bucket: string) => T,
): T[] {
  const byBucket = new Map(rows.map((row) => [row.bucket, row]));
  const result: T[] = [];
  const startDay = startOfUtcDay(startDate);
  const endDay = startOfUtcDay(endDate);
  for (let cursor = startDay.getTime(); cursor <= endDay.getTime(); cursor += DAY_MS) {
    const bucket = formatUtcDay(new Date(cursor));
    result.push(byBucket.get(bucket) ?? createEmpty(bucket));
  }
  return result;
}

export function toCsvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function buildCsv(headers: string[], rows: Array<Array<string | number | boolean | null | undefined>>): string {
  const lines = [headers.map(toCsvCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(toCsvCell).join(','));
  }
  return lines.join('\r\n');
}

function centsToRm(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function formatOwnerAnalyticsCsv(data: OwnerAnalytics): string {
  const sections: string[] = [];

  sections.push(
    buildCsv(
      [
        'Restaurant',
        'City',
        'Status',
        'Range',
        'Generated At',
        'Gross Revenue (RM)',
        'Delivered Revenue (RM)',
        'Eligible Orders',
        'AOV (RM)',
        'Completion Rate',
        'Cancellation Rate',
        'Avg Prep (min)',
        'Total Discounts (RM)',
        'Avg Rating',
        'Review Count',
      ],
      [
        [
          data.restaurant.name,
          data.restaurant.city,
          data.restaurant.status,
          data.range,
          data.generatedAt,
          centsToRm(data.kpis.grossRevenueCents.value),
          centsToRm(data.kpis.deliveredRevenueCents.value),
          data.kpis.eligibleOrders.value,
          centsToRm(data.kpis.averageOrderValueCents.value),
          `${data.kpis.completionRatePercent.value}%`,
          `${data.kpis.cancellationRatePercent.value}%`,
          data.kpis.avgPrepMinutes.value ?? '',
          centsToRm(data.kpis.totalDiscountCents.value),
          data.reviews.averageRating ?? '',
          data.reviews.reviewCount,
        ],
      ],
    ),
  );

  sections.push(
    buildCsv(
      ['Date Bucket', 'Gross Revenue (RM)', 'Delivered Revenue (RM)', 'Orders', 'Cancelled Orders'],
      data.series.map((point) => [
        point.bucket,
        centsToRm(point.revenueCents),
        centsToRm(point.deliveredRevenueCents),
        point.orderCount,
        point.cancelledCount,
      ]),
    ),
  );

  sections.push(
    buildCsv(
      ['Top Menu Item', 'Units Sold', 'Revenue (RM)'],
      data.topItems.map((item) => [item.itemName, item.quantitySold, centsToRm(item.revenueCents)]),
    ),
  );

  return sections.join('\r\n\r\n');
}

export function formatAdminAnalyticsCsv(data: AdminAnalytics): string {
  const sections: string[] = [];

  sections.push(
    buildCsv(
      [
        'Range',
        'Generated At',
        'Platform GMV (RM)',
        'Delivered GMV (RM)',
        'Eligible Orders',
        'AOV (RM)',
        'Completion Rate',
        'Cancellation Rate',
        'Avg Delivery (min)',
        'Active Restaurants',
        'Unpaid Stripe Abandoned',
      ],
      [
        [
          data.range,
          data.generatedAt,
          centsToRm(data.kpis.gmvCents.value),
          centsToRm(data.kpis.deliveredGmvCents.value),
          data.kpis.eligibleOrders.value,
          centsToRm(data.kpis.averageOrderValueCents.value),
          `${data.kpis.completionRatePercent.value}%`,
          `${data.kpis.cancellationRatePercent.value}%`,
          data.kpis.avgDeliveryMinutes.value ?? '',
          data.kpis.activeRestaurants.value,
          data.kpis.unpaidStripeAbandoned,
        ],
      ],
    ),
  );

  sections.push(
    buildCsv(
      ['Date Bucket', 'Platform GMV (RM)', 'Orders', 'Rider Earnings (RM)'],
      data.series.map((point) => [
        point.bucket,
        centsToRm(point.gmvCents),
        point.orderCount,
        centsToRm(point.riderEarningsCents),
      ]),
    ),
  );

  sections.push(
    buildCsv(
      ['Restaurant', 'City', 'Orders', 'Delivered', 'Completion Rate', 'GMV (RM)', 'Avg Rating'],
      data.restaurantLeaderboard.map((entry) => [
        entry.restaurantName,
        entry.city,
        entry.orderCount,
        entry.deliveredCount,
        `${entry.completionRatePercent}%`,
        centsToRm(entry.gmvCents),
        entry.averageRating ?? '',
      ]),
    ),
  );

  return sections.join('\r\n\r\n');
}
```

- [ ] **Step 4: Run tests to verify GREEN**

Run: `npm run test -w apps/api`
Expected: PASS (`auth.test.ts` + `analytics.test.ts`).

- [ ] **Step 5: Commit Task 2**

```bash
git add apps/api/src/analytics.ts apps/api/src/analytics.test.ts
git commit -m "feat(api): add analytics window, delta, series, and CSV helpers with tests" -- apps/api/src/analytics.ts apps/api/src/analytics.test.ts
```

---

### Task 3: PostgreSQL Analytics Queries & API Routes (TDD)

**Files:**

- Modify: `apps/api/src/analytics.test.ts`
- Modify: `apps/api/src/analytics.ts`
- Modify: `apps/api/src/routes.ts:1-20`, `apps/api/src/routes.ts:2310-2315`, `apps/api/src/routes.ts:3260-3268`

**Interfaces:**

- Consumes: `Queryable`, `resolveAnalyticsWindow`, `calculateDeltaPercent`, `fillDailySeries`, `ORDER_STATUSES`, `formatOwnerAnalyticsCsv`, `formatAdminAnalyticsCsv` from `apps/api/src/analytics.ts`; `auth`, `pool`, `ownedRestaurantId`, `isAdmin`, `restaurantIdQuerySchema` in `apps/api/src/routes.ts`.
- Produces:
  - `getOwnerAnalytics(db: Queryable, restaurantId: string, range: AnalyticsRange, now?: Date): Promise<OwnerAnalytics | null>`
  - `getAdminAnalytics(db: Queryable, range: AnalyticsRange, now?: Date): Promise<AdminAnalytics>`
  - HTTP routes:
    - `GET /api/owner/analytics`
    - `GET /api/owner/analytics/export`
    - `GET /api/admin/analytics`
    - `GET /api/admin/analytics/export`

- [ ] **Step 1: Add failing query-assembly tests to `apps/api/src/analytics.test.ts`**

Append tests for `getOwnerAnalytics` and `getAdminAnalytics` to `apps/api/src/analytics.test.ts`:

```ts
import { getAdminAnalytics, getOwnerAnalytics, type Queryable } from './analytics';

describe('getOwnerAnalytics', () => {
  it('returns null when the restaurant does not exist', async () => {
    const db: Queryable = {
      async query() {
        return { rows: [] };
      },
    };
    const result = await getOwnerAnalytics(db, '11111111-1111-4111-8111-111111111111', '7d');
    expect(result).toBeNull();
  });

  it('normalizes all 7 order statuses, both payment methods, deltas, and zero-filled daily buckets', async () => {
    const responses: Array<Record<string, unknown>[]> = [
      [{ id: '11111111-1111-4111-8111-111111111111', name: 'Mahbub Bistro', city: 'Kuala Lumpur', status: 'OPEN' }],
      [
        {
          cur_gross_cents: 6000,
          prev_gross_cents: 3000,
          cur_delivered_cents: 4000,
          prev_delivered_cents: 3000,
          cur_eligible: 3,
          prev_eligible: 2,
          cur_non_cancelled: 2,
          prev_non_cancelled: 2,
          cur_delivered: 2,
          prev_delivered: 2,
          cur_cancelled: 1,
          prev_cancelled: 0,
          cur_discount_cents: 500,
          prev_discount_cents: 250,
        },
      ],
      [{ cur_avg_prep_mins: 12.4, prev_avg_prep_mins: 15.5 }],
      [{ average_rating: 4.7, review_count: 11 }],
      [
        {
          bucket: '2026-12-02',
          revenue_cents: 6000,
          delivered_revenue_cents: 4000,
          order_count: 3,
          cancelled_count: 1,
        },
      ],
      [
        { status: 'DELIVERED', count: 2 },
        { status: 'CANCELLED', count: 1 },
      ],
      [{ method: 'STRIPE', order_count: 2, revenue_cents: 6000 }],
      [{ menu_item_id: 'm1', item_name: 'Nasi Lemak', quantity_sold: 4, revenue_cents: 4800 }],
      [{ orders_with_coupon: 1, total_discount_cents: 500 }],
      [{ code: 'MAHBUB10', uses: 1, discount_cents: 500 }],
    ];
    let index = 0;
    const db: Queryable = {
      async query<T extends Record<string, unknown>>() {
        return { rows: (responses[index++] || []) as T[] };
      },
    };

    const result = await getOwnerAnalytics(
      db,
      '11111111-1111-4111-8111-111111111111',
      '7d',
      new Date('2026-12-02T12:00:00.000Z'),
    );

    expect(result).not.toBeNull();
    expect(result!.kpis.grossRevenueCents).toEqual({ value: 6000, previous: 3000, deltaPercent: 100 });
    expect(result!.kpis.averageOrderValueCents).toEqual({ value: 3000, previous: 1500, deltaPercent: 100 });
    expect(result!.kpis.completionRatePercent).toEqual({ value: 66.7, previous: 100, deltaPercent: -33.3 });
    expect(result!.kpis.avgPrepMinutes).toEqual({ value: 12.4, previous: 15.5, deltaPercent: -20 });
    expect(result!.series).toHaveLength(7);
    expect(result!.series[0]).toEqual({
      bucket: '2026-11-26',
      revenueCents: 0,
      deliveredRevenueCents: 0,
      orderCount: 0,
      cancelledCount: 0,
    });
    expect(result!.series[6]).toEqual({
      bucket: '2026-12-02',
      revenueCents: 6000,
      deliveredRevenueCents: 4000,
      orderCount: 3,
      cancelledCount: 1,
    });
    expect(result!.statusFunnel).toHaveLength(7);
    expect(result!.statusFunnel.find((s) => s.status === 'PENDING')?.count).toBe(0);
    expect(result!.statusFunnel.find((s) => s.status === 'DELIVERED')?.count).toBe(2);
    expect(result!.paymentBreakdown).toEqual([
      { method: 'STRIPE', orderCount: 2, revenueCents: 6000 },
      { method: 'CASH', orderCount: 0, revenueCents: 0 },
    ]);
  });
});

describe('getAdminAnalytics', () => {
  it('aggregates platform KPIs, rider ops, payouts, and support health with full status coverage', async () => {
    const responses: Array<Record<string, unknown>[]> = [
      [
        {
          cur_gmv_cents: 25000,
          prev_gmv_cents: 20000,
          cur_delivered_cents: 22000,
          prev_delivered_cents: 18000,
          cur_eligible: 10,
          prev_eligible: 8,
          cur_non_cancelled: 9,
          prev_non_cancelled: 8,
          cur_delivered: 8,
          prev_delivered: 7,
          cur_cancelled: 1,
          prev_cancelled: 0,
          cur_active_restaurants: 3,
          prev_active_restaurants: 2,
          unpaid_abandoned: 2,
        },
      ],
      [{ cur_avg_delivery_mins: 19.5, prev_avg_delivery_mins: 22.0 }],
      [{ bucket: '2026-12-02', gmv_cents: 25000, order_count: 10, rider_earnings_cents: 3200 }],
      [
        { status: 'DELIVERED', count: 8 },
        { status: 'PREPARING', count: 1 },
        { status: 'CANCELLED', count: 1 },
      ],
      [
        { method: 'CASH', order_count: 4, revenue_cents: 9000 },
        { method: 'STRIPE', order_count: 5, revenue_cents: 16000 },
      ],
      [
        {
          restaurant_id: '11111111-1111-4111-8111-111111111111',
          restaurant_name: 'Mahbub Bistro',
          city: 'Kuala Lumpur',
          order_count: 6,
          delivered_count: 5,
          gmv_cents: 15000,
          average_rating: 4.9,
        },
      ],
      [
        { verification_status: 'PENDING', count: 2 },
        { verification_status: 'APPROVED', count: 5 },
      ],
      [
        { availability_status: 'ONLINE', count: 3 },
        { availability_status: 'ON_DELIVERY', count: 1 },
      ],
      [{ pending_cents: 1200, approved_cents: 800, paid_cents: 4500, void_cents: 0 }],
      [
        { status: 'OPEN', count: 3 },
        { status: 'RESOLVED', count: 5 },
      ],
      [{ avg_resolution_hours: 2.4 }],
    ];
    let index = 0;
    const db: Queryable = {
      async query<T extends Record<string, unknown>>() {
        return { rows: (responses[index++] || []) as T[] };
      },
    };

    const result = await getAdminAnalytics(db, '7d', new Date('2026-12-02T12:00:00.000Z'));

    expect(result.kpis.gmvCents).toEqual({ value: 25000, previous: 20000, deltaPercent: 25 });
    expect(result.kpis.unpaidStripeAbandoned).toBe(2);
    expect(result.kpis.avgDeliveryMinutes).toEqual({ value: 19.5, previous: 22, deltaPercent: -11.4 });
    expect(result.series).toHaveLength(7);
    expect(result.restaurantLeaderboard[0].completionRatePercent).toBe(83.3);
    expect(result.riderOps.verificationCounts).toEqual({
      DRAFT: 0,
      PENDING: 2,
      APPROVED: 5,
      REJECTED: 0,
      SUSPENDED: 0,
    });
    expect(result.riderOps.availabilityCounts).toEqual({ OFFLINE: 0, ONLINE: 3, ON_DELIVERY: 1 });
    expect(result.riderOps.payoutLiabilityCents).toEqual({
      pendingCents: 1200,
      approvedCents: 800,
      paidCents: 4500,
      voidCents: 0,
    });
    expect(result.supportHealth.statusCounts).toEqual({ OPEN: 3, IN_PROGRESS: 0, RESOLVED: 5, CLOSED: 0 });
    expect(result.supportHealth.avgResolutionHours).toBe(2.4);
  });
});
```

- [ ] **Step 2: Run tests to verify RED**

Run: `npm run test -w apps/api`
Expected: FAIL because `getOwnerAnalytics` and `getAdminAnalytics` are not exported yet.

- [ ] **Step 3: Implement `getOwnerAnalytics` and `getAdminAnalytics` in `apps/api/src/analytics.ts`**

Add the SQL helpers and `getOwnerAnalytics` / `getAdminAnalytics` to `apps/api/src/analytics.ts`:

- Enforce canonical eligibility `(o.payment_method <> 'STRIPE' OR o.payment_status = 'PAID')`.
- For `'all'`, determine bucket granularity (`day` if span ≤ 90d, `week` if ≤ 540d, else `month`) using SQL `date_trunc` in UTC.
- Normalize `statusFunnel` across all 7 `ORDER_STATUSES`, `paymentBreakdown` across `['STRIPE', 'CASH']`, `verificationCounts`, `availabilityCounts`, and `supportHealth.statusCounts` so no key is ever missing.
- Round rates/durations cleanly to 1 decimal place and compute `averageOrderValueCents` as integer cents.

- [ ] **Step 4: Wire the 4 thin endpoints in `apps/api/src/routes.ts`**

1. Import analytics functions at the top of `apps/api/src/routes.ts`:

```ts
import {
  analyticsRangeSchema,
  formatAdminAnalyticsCsv,
  formatOwnerAnalyticsCsv,
  getAdminAnalytics,
  getOwnerAnalytics,
} from './analytics';
```

2. Add owner endpoints right before `router.get('/owner/orders', ...)`:

```ts
router.get('/owner/analytics', auth, async (req, res, next) => {
  try {
    const query = z
      .object({
        restaurantId: z.string().uuid().optional(),
        range: analyticsRangeSchema,
      })
      .parse(req.query);
    const restaurantId = await ownedRestaurantId(req.userId!, query.restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const analytics = await getOwnerAnalytics(pool, restaurantId, query.range);
    if (!analytics) return res.status(404).json({ error: 'Restaurant profile not found' });
    return res.json(analytics);
  } catch (error) {
    next(error);
  }
});

router.get('/owner/analytics/export', auth, async (req, res, next) => {
  try {
    const query = z
      .object({
        restaurantId: z.string().uuid().optional(),
        range: analyticsRangeSchema,
      })
      .parse(req.query);
    const restaurantId = await ownedRestaurantId(req.userId!, query.restaurantId);
    if (!restaurantId) return res.status(404).json({ error: 'Restaurant profile not found' });
    const analytics = await getOwnerAnalytics(pool, restaurantId, query.range);
    if (!analytics) return res.status(404).json({ error: 'Restaurant profile not found' });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="mahbub-owner-analytics-${query.range}.csv"`);
    return res.send(formatOwnerAnalyticsCsv(analytics));
  } catch (error) {
    next(error);
  }
});
```

3. Add admin endpoints right after `router.post('/admin/riders/:userId/verification/cancel', ...)`:

```ts
router.get('/admin/analytics', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    const { range } = z.object({ range: analyticsRangeSchema }).parse(req.query);
    const analytics = await getAdminAnalytics(pool, range);
    return res.json(analytics);
  } catch (error) {
    next(error);
  }
});

router.get('/admin/analytics/export', auth, async (req, res, next) => {
  try {
    if (!(await isAdmin(req.userId!))) return res.status(403).json({ error: 'Administrator access is required' });
    const { range } = z.object({ range: analyticsRangeSchema }).parse(req.query);
    const analytics = await getAdminAnalytics(pool, range);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="mahbub-platform-analytics-${range}.csv"`);
    return res.send(formatAdminAnalyticsCsv(analytics));
  } catch (error) {
    next(error);
  }
});
```

- [ ] **Step 5: Run tests and API build to verify GREEN**

Run: `npm run test -w apps/api && npm run build -w apps/api`
Expected: All Vitest tests pass and TypeScript compiles cleanly with exit code 0.

- [ ] **Step 6: Commit Task 3**

```bash
git add apps/api/src/analytics.ts apps/api/src/analytics.test.ts apps/api/src/routes.ts
git commit -m "feat(api): add Owner and Authority analytics endpoints and CSV export" -- apps/api/src/analytics.ts apps/api/src/analytics.test.ts apps/api/src/routes.ts
```

---

### Task 4: Frontend CSV Download Helper, Styles & `apps/web/src/analytics.tsx`

**Files:**

- Modify: `apps/web/src/api.ts:1-23`
- Modify: `apps/web/src/styles.css:1-3`
- Create: `apps/web/src/analytics.tsx`

**Interfaces:**

- Consumes: `api` and `downloadAuthenticatedCsv` from `apps/web/src/api.ts`; API JSON contracts from Task 3 (`/owner/analytics`, `/owner/analytics/export`, `/admin/analytics`, `/admin/analytics/export`).
- Produces:
  - `downloadAuthenticatedCsv(path: string, fallbackFilename: string): Promise<void>` in `apps/web/src/api.ts`
  - `OwnerAnalyticsPanel({ restaurantId }: { restaurantId: string }): JSX.Element` in `apps/web/src/analytics.tsx`
  - `AuthorityAnalyticsPanel(): JSX.Element` in `apps/web/src/analytics.tsx`

- [ ] **Step 1: Add `downloadAuthenticatedCsv` to `apps/web/src/api.ts`**

Append to `apps/web/src/api.ts`:

```ts
export async function downloadAuthenticatedCsv(path: string, fallbackFilename: string): Promise<void> {
  const token = localStorage.getItem('accessToken');
  const response = await fetch(`${API}${path}`, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as ErrorPayload;
    throw new Error(body.error || 'Unable to export CSV right now.');
  }

  const disposition = response.headers.get('Content-Disposition') || '';
  const match = disposition.match(/filename="?([^";]+)"?/i);
  const filename = match?.[1] || fallbackFilename;
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
```

- [ ] **Step 2: Add accessible tab-indicator & responsive-table CSS helpers to `apps/web/src/styles.css`**

Add forced-colors-safe tab underline (`[role="tab"][aria-selected="true"]::after`) and `.analytics-table-region` container-query rules in `apps/web/src/styles.css`.

- [ ] **Step 3: Create `apps/web/src/analytics.tsx`**

Implement:

- `RangeToolbar` (`7d`, `30d`, `90d`, `all` segmented selector, Refresh button, Export CSV button with busy spinner & error reporting).
- `KpiCard` (`tabular-nums`, RM/count/rate/duration formatting, trend badge with `invertTrend` option for cancellation rate and prep/delivery time).
- `TimelineChart` (responsive SVG area + bar chart with `Revenue (RM)` / `Orders` toggle, horizontal gridlines, sparse date axis ticks, hover + keyboard-focusable points with active bucket readout bar).
- `OrderFunnelChart` (proportional horizontal bars across all 7 `order_status` states with counts & share %).
- `PaymentSplitBar` (stacked Stripe vs Cash visual bar + breakdown legend).
- `OwnerAnalyticsPanel({ restaurantId })` with race-safe `AbortController` / stale-request guard, skeleton loading, empty-period state, retryable error banner, top 10 menu items ranked bars, coupon impact, and customer ratings.
- `AuthorityAnalyticsPanel()` with race-safe loading, skeleton/empty/error states, semantic responsive Restaurant Leaderboard table (`tabIndex={0} role="region"`, `<caption>`, `<th scope="col">`, `<th scope="row">`), Rider Operations & Payout Liability snapshot, and Support Desk Health card.

- [ ] **Step 4: Typecheck and build web workspace**

Run: `npm run build -w apps/web`
Expected: `tsc --noEmit && vite build` succeeds with exit code 0.

- [ ] **Step 5: Commit Task 4**

```bash
git add apps/web/src/api.ts apps/web/src/styles.css apps/web/src/analytics.tsx
git commit -m "feat(web): add Owner and Authority analytics dashboards with SVG charts and CSV export" -- apps/web/src/api.ts apps/web/src/styles.css apps/web/src/analytics.tsx
```

---

### Task 5: Wire Owner Analytics Tab, Tabbed Authority Workspace, Docs & End-to-End Verification

**Files:**

- Modify: `apps/web/src/main.tsx:1-20`
- Modify: `apps/web/src/main.tsx:998-1095` (`RiderAuthorityPage`)
- Modify: `apps/web/src/main.tsx:1885-2065` (`RestaurantDashboard`)
- Modify: `README.md:275-336`

**Interfaces:**

- Consumes: `OwnerAnalyticsPanel`, `AuthorityAnalyticsPanel` from `apps/web/src/analytics.tsx`.
- Produces: Integrated **Analytics** tab in `RestaurantDashboard` and accessible single-row tabbed navigation (`Analytics`, `Rider verification`, `Rider payouts`, `Support desk`) in `RiderAuthorityPage`.

- [ ] **Step 1: Import `OwnerAnalyticsPanel` and `AuthorityAnalyticsPanel` in `apps/web/src/main.tsx`**

Add import near top of `apps/web/src/main.tsx`:

```ts
import { AuthorityAnalyticsPanel, OwnerAnalyticsPanel } from './analytics';
```

- [ ] **Step 2: Refactor `RiderAuthorityPage` to an accessible single-row tabbed workspace**

- Add `type AuthorityTab = 'analytics' | 'verification' | 'payouts' | 'support'` defaulting to `'analytics'`.
- Render a single-row horizontal `role="tablist"` (`flex overflow-x-auto`) with `role="tab"`, `aria-selected`, forced-colors-safe selected indicator class (`authority-tab`), and ArrowLeft/ArrowRight/Home/End keyboard navigation.
- Render active tab panel inside `<div role="tabpanel" aria-labelledby={...}>`:
  - `'analytics'` → `<AuthorityAnalyticsPanel />`
  - `'verification'` → existing rider verification queue + refresh button + document preview modal
  - `'payouts'` → existing `<AuthorityRiderPayoutPanel />`
  - `'support'` → existing `<AuthoritySupportPanel />`
- Keep header, `/authority/riders` route, Customer workspace button, and Sign out intact.

- [ ] **Step 3: Add `Analytics` tab to `RestaurantDashboard`**

- Change `workspace` type to `'profile' | 'menu' | 'orders' | 'analytics'`.
- Preserve `workspace` when switching between existing managed restaurants in `selectRestaurant(id)` (only reset to `'profile'` in `startCreating()`).
- Update workspace heading & subtitle for `'analytics'`.
- Add `'analytics'` to the single-row workspace tab bar (`Restaurant profile`, `Menu & pricing`, `Orders`, `Analytics`).
- Render `<OwnerAnalyticsPanel restaurantId={restaurant.id} />` (or empty-restaurant guard when no restaurant is claimed/created).

- [ ] **Step 4: Document the 4 new endpoints in `README.md`**

Add `GET /api/owner/analytics`, `GET /api/owner/analytics/export` under Restaurant owner and `GET /api/admin/analytics`, `GET /api/admin/analytics/export` under Rider operations administrator in `README.md`.

- [ ] **Step 5: Run full verification suite**

Run:

```bash
npm run test
npm run build
```

Expected:

- All Vitest tests pass (`0` failures).
- Both `apps/api` and `apps/web` TypeScript + production builds exit `0`.

- [ ] **Step 6: Commit Task 5**

```bash
git add apps/web/src/main.tsx README.md
git commit -m "feat(web): wire Owner analytics tab and tabbed Authority workspace" -- apps/web/src/main.tsx README.md
```
