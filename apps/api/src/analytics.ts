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
    refundsPending: number;
    refundedOrders: number;
    openDisputes: number;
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
        'Refunds Pending',
        'Refunded Orders',
        'Open Card Disputes',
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
          data.kpis.refundsPending,
          data.kpis.refundedOrders,
          data.kpis.openDisputes,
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

const ELIGIBLE_ORDER_SQL = `(o.payment_method <> 'STRIPE' OR o.payment_status IN ('PAID','REFUND_PENDING','REFUNDED','PARTIALLY_REFUNDED'))`;
// Claiming a restaurant must not reveal the previous owner's orders, matching the order list.
const OWNER_VISIBLE_ORDER_SQL = `o.created_at >= (SELECT COALESCE(owner_assigned_at, created_at) FROM restaurants WHERE id = o.restaurant_id)`;

function toInt(value: unknown): number {
  const num = Number(value ?? 0);
  return Number.isFinite(num) ? Math.round(num) : 0;
}

function toNullableOneDecimal(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num * 10) / 10 : null;
}

function ratePercent(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator * 1000) / denominator) / 10;
}

function averageCents(totalCents: number, count: number): number {
  if (count <= 0) return 0;
  return Math.round(totalCents / count);
}

function buildKpi(current: number, previous: number | null): KpiMetric {
  return {
    value: current,
    previous,
    deltaPercent: calculateDeltaPercent(current, previous),
  };
}

function buildNullableKpi(current: number | null, previous: number | null): NullableKpiMetric {
  return {
    value: current,
    previous,
    deltaPercent: calculateDeltaPercent(current, previous),
  };
}

function normalizeStatusFunnel(
  rows: Array<{ status?: unknown; count?: unknown }>,
): Array<{ status: OrderStatus; count: number }> {
  const map = new Map<string, number>();
  for (const row of rows) {
    if (typeof row.status === 'string') map.set(row.status, toInt(row.count));
  }
  return ORDER_STATUSES.map((status) => ({ status, count: map.get(status) ?? 0 }));
}

function normalizePaymentBreakdown(
  rows: Array<{ method?: unknown; order_count?: unknown; revenue_cents?: unknown }>,
): Array<{ method: PaymentMethod; orderCount: number; revenueCents: number }> {
  const methods: PaymentMethod[] = ['STRIPE', 'CASH'];
  const map = new Map<string, { orderCount: number; revenueCents: number }>();
  for (const row of rows) {
    if (typeof row.method === 'string') {
      map.set(row.method, {
        orderCount: toInt(row.order_count),
        revenueCents: toInt(row.revenue_cents),
      });
    }
  }
  return methods.map((method) => ({
    method,
    orderCount: map.get(method)?.orderCount ?? 0,
    revenueCents: map.get(method)?.revenueCents ?? 0,
  }));
}

export async function getOwnerAnalytics(
  db: Queryable,
  restaurantId: string,
  range: AnalyticsRange,
  now: Date = new Date(),
): Promise<OwnerAnalytics | null> {
  const restaurantRow = (
    await db.query<{ id: string; name: string; city: string; status: 'OPEN' | 'BUSY' | 'CLOSED' }>(
      'SELECT id, name, city, status FROM restaurants WHERE id=$1',
      [restaurantId],
    )
  ).rows[0];
  if (!restaurantRow) return null;

  const window = resolveAnalyticsWindow(range, now);
  const hasComparison = window.currentStart !== null && window.previousStart !== null && window.previousEnd !== null;
  const curStart = window.currentStart;
  const curEnd = window.currentEnd;
  const prevStart = window.previousStart;
  const prevEnd = window.previousEnd;

  const [
    summaryResult,
    prepResult,
    reviewsResult,
    seriesResult,
    funnelResult,
    paymentResult,
    topItemsResult,
    couponSummaryResult,
    topCouponsResult,
  ] = await Promise.all([
    db.query(
      `SELECT
         COALESCE(SUM(o.total_cents) FILTER (WHERE o.status <> 'CANCELLED' AND ($2::timestamptz IS NULL OR o.created_at >= $2) AND o.created_at <= $3), 0)::bigint AS cur_gross_cents,
         COALESCE(SUM(o.total_cents) FILTER (WHERE o.status <> 'CANCELLED' AND $4::timestamptz IS NOT NULL AND o.created_at >= $4 AND o.created_at < $5), 0)::bigint AS prev_gross_cents,
         COALESCE(SUM(o.total_cents) FILTER (WHERE o.status = 'DELIVERED' AND ($2::timestamptz IS NULL OR o.created_at >= $2) AND o.created_at <= $3), 0)::bigint AS cur_delivered_cents,
         COALESCE(SUM(o.total_cents) FILTER (WHERE o.status = 'DELIVERED' AND $4::timestamptz IS NOT NULL AND o.created_at >= $4 AND o.created_at < $5), 0)::bigint AS prev_delivered_cents,
         COUNT(*) FILTER (WHERE ($2::timestamptz IS NULL OR o.created_at >= $2) AND o.created_at <= $3)::int AS cur_eligible,
         COUNT(*) FILTER (WHERE $4::timestamptz IS NOT NULL AND o.created_at >= $4 AND o.created_at < $5)::int AS prev_eligible,
         COUNT(*) FILTER (WHERE o.status <> 'CANCELLED' AND ($2::timestamptz IS NULL OR o.created_at >= $2) AND o.created_at <= $3)::int AS cur_non_cancelled,
         COUNT(*) FILTER (WHERE o.status <> 'CANCELLED' AND $4::timestamptz IS NOT NULL AND o.created_at >= $4 AND o.created_at < $5)::int AS prev_non_cancelled,
         COUNT(*) FILTER (WHERE o.status = 'DELIVERED' AND ($2::timestamptz IS NULL OR o.created_at >= $2) AND o.created_at <= $3)::int AS cur_delivered,
         COUNT(*) FILTER (WHERE o.status = 'DELIVERED' AND $4::timestamptz IS NOT NULL AND o.created_at >= $4 AND o.created_at < $5)::int AS prev_delivered,
         COUNT(*) FILTER (WHERE o.status = 'CANCELLED' AND ($2::timestamptz IS NULL OR o.created_at >= $2) AND o.created_at <= $3)::int AS cur_cancelled,
         COUNT(*) FILTER (WHERE o.status = 'CANCELLED' AND $4::timestamptz IS NOT NULL AND o.created_at >= $4 AND o.created_at < $5)::int AS prev_cancelled,
         COALESCE(SUM(o.discount_cents) FILTER (WHERE o.status <> 'CANCELLED' AND ($2::timestamptz IS NULL OR o.created_at >= $2) AND o.created_at <= $3), 0)::bigint AS cur_discount_cents,
         COALESCE(SUM(o.discount_cents) FILTER (WHERE o.status <> 'CANCELLED' AND $4::timestamptz IS NOT NULL AND o.created_at >= $4 AND o.created_at < $5), 0)::bigint AS prev_discount_cents
       FROM orders o
       WHERE o.restaurant_id = $1 AND ${OWNER_VISIBLE_ORDER_SQL} AND ${ELIGIBLE_ORDER_SQL}`,
      [restaurantId, curStart, curEnd, prevStart, prevEnd],
    ),
    db.query(
      `WITH prep_orders AS (
         SELECT
           o.created_at,
           EXTRACT(EPOCH FROM (
             MIN(e.created_at) FILTER (WHERE e.status = 'READY')
             - COALESCE(MIN(e.created_at) FILTER (WHERE e.status = 'CONFIRMED'), o.created_at)
           )) / 60.0 AS prep_mins
         FROM orders o
         JOIN order_status_events e ON e.order_id = o.id
         WHERE o.restaurant_id = $1 AND ${OWNER_VISIBLE_ORDER_SQL}
           AND o.status <> 'CANCELLED'
           AND ${ELIGIBLE_ORDER_SQL}
           AND ($4::timestamptz IS NULL OR o.created_at >= $4)
           AND o.created_at <= $3
         GROUP BY o.id, o.created_at
         HAVING MIN(e.created_at) FILTER (WHERE e.status = 'READY') IS NOT NULL
       )
       SELECT
         ROUND(AVG(prep_mins) FILTER (WHERE prep_mins >= 0 AND ($2::timestamptz IS NULL OR created_at >= $2) AND created_at <= $3)::numeric, 1)::float AS cur_avg_prep_mins,
         ROUND(AVG(prep_mins) FILTER (WHERE prep_mins >= 0 AND $4::timestamptz IS NOT NULL AND created_at >= $4 AND created_at < $5)::numeric, 1)::float AS prev_avg_prep_mins
       FROM prep_orders`,
      [restaurantId, curStart, curEnd, prevStart, prevEnd],
    ),
    db.query(
      `SELECT ROUND(AVG(rating)::numeric, 1)::float AS average_rating, COUNT(*)::int AS review_count
       FROM reviews
       WHERE restaurant_id = $1
         AND target_type = 'RESTAURANT'
         AND created_at >= (SELECT COALESCE(owner_assigned_at, created_at) FROM restaurants WHERE id = $1)
         AND ($2::timestamptz IS NULL OR created_at >= $2)
         AND created_at <= $3`,
      [restaurantId, curStart, curEnd],
    ),
    curStart
      ? db.query(
          `SELECT
             to_char(date_trunc('day', o.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS bucket,
             COALESCE(SUM(o.total_cents) FILTER (WHERE o.status <> 'CANCELLED'), 0)::bigint AS revenue_cents,
             COALESCE(SUM(o.total_cents) FILTER (WHERE o.status = 'DELIVERED'), 0)::bigint AS delivered_revenue_cents,
             COUNT(*)::int AS order_count,
             COUNT(*) FILTER (WHERE o.status = 'CANCELLED')::int AS cancelled_count
           FROM orders o
           WHERE o.restaurant_id = $1 AND ${OWNER_VISIBLE_ORDER_SQL}
             AND ${ELIGIBLE_ORDER_SQL}
             AND o.created_at >= $2
             AND o.created_at <= $3
           GROUP BY 1
           ORDER BY 1`,
          [restaurantId, curStart, curEnd],
        )
      : db.query(
          `WITH bounds AS (
             SELECT MIN(o.created_at) AS min_at, MAX(o.created_at) AS max_at
             FROM orders o
             WHERE o.restaurant_id = $1 AND ${OWNER_VISIBLE_ORDER_SQL} AND ${ELIGIBLE_ORDER_SQL} AND o.created_at <= $2
           ),
           gran AS (
             SELECT CASE
               WHEN min_at IS NULL OR EXTRACT(EPOCH FROM (max_at - min_at)) <= 90 * 86400 THEN 'day'
               WHEN EXTRACT(EPOCH FROM (max_at - min_at)) <= 540 * 86400 THEN 'week'
               ELSE 'month'
             END AS unit
             FROM bounds
           )
           SELECT
             to_char(date_trunc((SELECT unit FROM gran), o.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS bucket,
             COALESCE(SUM(o.total_cents) FILTER (WHERE o.status <> 'CANCELLED'), 0)::bigint AS revenue_cents,
             COALESCE(SUM(o.total_cents) FILTER (WHERE o.status = 'DELIVERED'), 0)::bigint AS delivered_revenue_cents,
             COUNT(*)::int AS order_count,
             COUNT(*) FILTER (WHERE o.status = 'CANCELLED')::int AS cancelled_count
           FROM orders o
           WHERE o.restaurant_id = $1 AND ${OWNER_VISIBLE_ORDER_SQL} AND ${ELIGIBLE_ORDER_SQL} AND o.created_at <= $2
           GROUP BY 1
           ORDER BY 1`,
          [restaurantId, curEnd],
        ),
    db.query(
      `SELECT o.status, COUNT(*)::int AS count
       FROM orders o
       WHERE o.restaurant_id = $1 AND ${OWNER_VISIBLE_ORDER_SQL}
         AND ${ELIGIBLE_ORDER_SQL}
         AND ($2::timestamptz IS NULL OR o.created_at >= $2)
         AND o.created_at <= $3
       GROUP BY o.status`,
      [restaurantId, curStart, curEnd],
    ),
    db.query(
      `SELECT o.payment_method AS method, COUNT(*)::int AS order_count, COALESCE(SUM(o.total_cents), 0)::bigint AS revenue_cents
       FROM orders o
       WHERE o.restaurant_id = $1 AND ${OWNER_VISIBLE_ORDER_SQL}
         AND o.status <> 'CANCELLED'
         AND ${ELIGIBLE_ORDER_SQL}
         AND ($2::timestamptz IS NULL OR o.created_at >= $2)
         AND o.created_at <= $3
       GROUP BY o.payment_method`,
      [restaurantId, curStart, curEnd],
    ),
    db.query(
      `SELECT
         oi.menu_item_id,
         oi.item_name,
         COALESCE(SUM(oi.quantity), 0)::int AS quantity_sold,
         COALESCE(SUM(oi.line_total_cents), 0)::bigint AS revenue_cents
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       WHERE o.restaurant_id = $1 AND ${OWNER_VISIBLE_ORDER_SQL}
         AND o.status <> 'CANCELLED'
         AND ${ELIGIBLE_ORDER_SQL}
         AND ($2::timestamptz IS NULL OR o.created_at >= $2)
         AND o.created_at <= $3
       GROUP BY oi.menu_item_id, oi.item_name
       ORDER BY revenue_cents DESC, quantity_sold DESC, oi.item_name ASC
       LIMIT 10`,
      [restaurantId, curStart, curEnd],
    ),
    db.query(
      `SELECT
         COUNT(*) FILTER (WHERE o.coupon_code IS NOT NULL OR o.discount_cents > 0)::int AS orders_with_coupon,
         COALESCE(SUM(o.discount_cents), 0)::bigint AS total_discount_cents
       FROM orders o
       WHERE o.restaurant_id = $1 AND ${OWNER_VISIBLE_ORDER_SQL}
         AND o.status <> 'CANCELLED'
         AND ${ELIGIBLE_ORDER_SQL}
         AND ($2::timestamptz IS NULL OR o.created_at >= $2)
         AND o.created_at <= $3`,
      [restaurantId, curStart, curEnd],
    ),
    db.query(
      `SELECT UPPER(o.coupon_code) AS code, COUNT(*)::int AS uses, COALESCE(SUM(o.discount_cents), 0)::bigint AS discount_cents
       FROM orders o
       WHERE o.restaurant_id = $1 AND ${OWNER_VISIBLE_ORDER_SQL}
         AND o.status <> 'CANCELLED'
         AND ${ELIGIBLE_ORDER_SQL}
         AND o.coupon_code IS NOT NULL
         AND ($2::timestamptz IS NULL OR o.created_at >= $2)
         AND o.created_at <= $3
       GROUP BY UPPER(o.coupon_code)
       ORDER BY discount_cents DESC, uses DESC
       LIMIT 5`,
      [restaurantId, curStart, curEnd],
    ),
  ]);

  const s = summaryResult.rows[0] || {};
  const curGross = toInt(s.cur_gross_cents);
  const prevGross = hasComparison ? toInt(s.prev_gross_cents) : null;
  const curDeliveredCents = toInt(s.cur_delivered_cents);
  const prevDeliveredCents = hasComparison ? toInt(s.prev_delivered_cents) : null;
  const curEligible = toInt(s.cur_eligible);
  const prevEligible = hasComparison ? toInt(s.prev_eligible) : null;
  const curNonCancelled = toInt(s.cur_non_cancelled);
  const prevNonCancelled = hasComparison ? toInt(s.prev_non_cancelled) : null;
  const curDelivered = toInt(s.cur_delivered);
  const prevDelivered = hasComparison ? toInt(s.prev_delivered) : null;
  const curCancelled = toInt(s.cur_cancelled);
  const prevCancelled = hasComparison ? toInt(s.prev_cancelled) : null;
  const curDiscount = toInt(s.cur_discount_cents);
  const prevDiscount = hasComparison ? toInt(s.prev_discount_cents) : null;

  const prep = prepResult.rows[0] || {};
  const curPrep = toNullableOneDecimal(prep.cur_avg_prep_mins);
  const prevPrep = hasComparison ? toNullableOneDecimal(prep.prev_avg_prep_mins) : null;

  const rev = reviewsResult.rows[0] || {};
  const rawSeries = seriesResult.rows.map((row) => ({
    bucket: String(row.bucket),
    revenueCents: toInt(row.revenue_cents),
    deliveredRevenueCents: toInt(row.delivered_revenue_cents),
    orderCount: toInt(row.order_count),
    cancelledCount: toInt(row.cancelled_count),
  }));

  const series = curStart
    ? fillDailySeries(rawSeries, curStart, curEnd, (bucket) => ({
        bucket,
        revenueCents: 0,
        deliveredRevenueCents: 0,
        orderCount: 0,
        cancelledCount: 0,
      }))
    : rawSeries;

  const couponSummary = couponSummaryResult.rows[0] || {};

  return {
    range,
    generatedAt: now.toISOString(),
    restaurant: restaurantRow,
    kpis: {
      grossRevenueCents: buildKpi(curGross, prevGross),
      deliveredRevenueCents: buildKpi(curDeliveredCents, prevDeliveredCents),
      eligibleOrders: buildKpi(curEligible, prevEligible),
      averageOrderValueCents: buildKpi(
        averageCents(curGross, curNonCancelled),
        prevGross !== null && prevNonCancelled !== null ? averageCents(prevGross, prevNonCancelled) : null,
      ),
      completionRatePercent: buildKpi(
        ratePercent(curDelivered, curEligible),
        prevDelivered !== null && prevEligible !== null ? ratePercent(prevDelivered, prevEligible) : null,
      ),
      cancellationRatePercent: buildKpi(
        ratePercent(curCancelled, curEligible),
        prevCancelled !== null && prevEligible !== null ? ratePercent(prevCancelled, prevEligible) : null,
      ),
      avgPrepMinutes: buildNullableKpi(curPrep, prevPrep),
      totalDiscountCents: buildKpi(curDiscount, prevDiscount),
    },
    reviews: {
      averageRating: toNullableOneDecimal(rev.average_rating),
      reviewCount: toInt(rev.review_count),
    },
    series,
    statusFunnel: normalizeStatusFunnel(funnelResult.rows),
    paymentBreakdown: normalizePaymentBreakdown(paymentResult.rows),
    topItems: topItemsResult.rows.map((row) => ({
      menuItemId: row.menu_item_id ? String(row.menu_item_id) : null,
      itemName: String(row.item_name),
      quantitySold: toInt(row.quantity_sold),
      revenueCents: toInt(row.revenue_cents),
    })),
    couponImpact: {
      ordersWithCoupon: toInt(couponSummary.orders_with_coupon),
      totalDiscountCents: toInt(couponSummary.total_discount_cents),
      topCoupons: topCouponsResult.rows.map((row) => ({
        code: String(row.code),
        uses: toInt(row.uses),
        discountCents: toInt(row.discount_cents),
      })),
    },
  };
}

export async function getAdminAnalytics(
  db: Queryable,
  range: AnalyticsRange,
  now: Date = new Date(),
): Promise<AdminAnalytics> {
  const window = resolveAnalyticsWindow(range, now);
  const hasComparison = window.currentStart !== null && window.previousStart !== null && window.previousEnd !== null;
  const curStart = window.currentStart;
  const curEnd = window.currentEnd;
  const prevStart = window.previousStart;
  const prevEnd = window.previousEnd;

  const [
    summaryResult,
    deliveryResult,
    seriesResult,
    funnelResult,
    paymentResult,
    leaderboardResult,
    riderVerificationResult,
    riderAvailabilityResult,
    payoutLiabilityResult,
    supportStatusResult,
    supportResolutionResult,
  ] = await Promise.all([
    db.query(
      `SELECT
         COALESCE(SUM(o.total_cents) FILTER (WHERE ${ELIGIBLE_ORDER_SQL} AND o.status <> 'CANCELLED' AND ($1::timestamptz IS NULL OR o.created_at >= $1) AND o.created_at <= $2), 0)::bigint AS cur_gmv_cents,
         COALESCE(SUM(o.total_cents) FILTER (WHERE ${ELIGIBLE_ORDER_SQL} AND o.status <> 'CANCELLED' AND $3::timestamptz IS NOT NULL AND o.created_at >= $3 AND o.created_at < $4), 0)::bigint AS prev_gmv_cents,
         COALESCE(SUM(o.total_cents) FILTER (WHERE ${ELIGIBLE_ORDER_SQL} AND o.status = 'DELIVERED' AND ($1::timestamptz IS NULL OR o.created_at >= $1) AND o.created_at <= $2), 0)::bigint AS cur_delivered_cents,
         COALESCE(SUM(o.total_cents) FILTER (WHERE ${ELIGIBLE_ORDER_SQL} AND o.status = 'DELIVERED' AND $3::timestamptz IS NOT NULL AND o.created_at >= $3 AND o.created_at < $4), 0)::bigint AS prev_delivered_cents,
         COUNT(*) FILTER (WHERE ${ELIGIBLE_ORDER_SQL} AND ($1::timestamptz IS NULL OR o.created_at >= $1) AND o.created_at <= $2)::int AS cur_eligible,
         COUNT(*) FILTER (WHERE ${ELIGIBLE_ORDER_SQL} AND $3::timestamptz IS NOT NULL AND o.created_at >= $3 AND o.created_at < $4)::int AS prev_eligible,
         COUNT(*) FILTER (WHERE ${ELIGIBLE_ORDER_SQL} AND o.status <> 'CANCELLED' AND ($1::timestamptz IS NULL OR o.created_at >= $1) AND o.created_at <= $2)::int AS cur_non_cancelled,
         COUNT(*) FILTER (WHERE ${ELIGIBLE_ORDER_SQL} AND o.status <> 'CANCELLED' AND $3::timestamptz IS NOT NULL AND o.created_at >= $3 AND o.created_at < $4)::int AS prev_non_cancelled,
         COUNT(*) FILTER (WHERE ${ELIGIBLE_ORDER_SQL} AND o.status = 'DELIVERED' AND ($1::timestamptz IS NULL OR o.created_at >= $1) AND o.created_at <= $2)::int AS cur_delivered,
         COUNT(*) FILTER (WHERE ${ELIGIBLE_ORDER_SQL} AND o.status = 'DELIVERED' AND $3::timestamptz IS NOT NULL AND o.created_at >= $3 AND o.created_at < $4)::int AS prev_delivered,
         COUNT(*) FILTER (WHERE ${ELIGIBLE_ORDER_SQL} AND o.status = 'CANCELLED' AND ($1::timestamptz IS NULL OR o.created_at >= $1) AND o.created_at <= $2)::int AS cur_cancelled,
         COUNT(*) FILTER (WHERE ${ELIGIBLE_ORDER_SQL} AND o.status = 'CANCELLED' AND $3::timestamptz IS NOT NULL AND o.created_at >= $3 AND o.created_at < $4)::int AS prev_cancelled,
         COUNT(DISTINCT o.restaurant_id) FILTER (WHERE ${ELIGIBLE_ORDER_SQL} AND o.status <> 'CANCELLED' AND ($1::timestamptz IS NULL OR o.created_at >= $1) AND o.created_at <= $2)::int AS cur_active_restaurants,
         COUNT(DISTINCT o.restaurant_id) FILTER (WHERE ${ELIGIBLE_ORDER_SQL} AND o.status <> 'CANCELLED' AND $3::timestamptz IS NOT NULL AND o.created_at >= $3 AND o.created_at < $4)::int AS prev_active_restaurants,
         COUNT(*) FILTER (WHERE o.payment_method = 'STRIPE' AND o.payment_status = 'UNPAID' AND ($1::timestamptz IS NULL OR o.created_at >= $1) AND o.created_at <= $2)::int AS unpaid_abandoned,
         COUNT(*) FILTER (WHERE o.payment_status = 'REFUND_PENDING' AND ($1::timestamptz IS NULL OR o.created_at >= $1) AND o.created_at <= $2)::int AS refunds_pending,
         COUNT(*) FILTER (WHERE o.payment_status IN ('REFUNDED','PARTIALLY_REFUNDED') AND ($1::timestamptz IS NULL OR o.created_at >= $1) AND o.created_at <= $2)::int AS refunded_orders,
         COUNT(*) FILTER (WHERE o.stripe_dispute_status IN ('needs_response','warning_needs_response','under_review','warning_under_review') AND ($1::timestamptz IS NULL OR o.created_at >= $1) AND o.created_at <= $2)::int AS open_disputes
       FROM orders o`,
      [curStart, curEnd, prevStart, prevEnd],
    ),
    db.query(
      `WITH delivery_orders AS (
         SELECT
           o.created_at,
           EXTRACT(EPOCH FROM (
             MIN(e.created_at) FILTER (WHERE e.status = 'DELIVERED')
             - MIN(e.created_at) FILTER (WHERE e.status = 'PICKED_UP')
           )) / 60.0 AS delivery_mins
         FROM orders o
         JOIN order_status_events e ON e.order_id = o.id
         WHERE ${ELIGIBLE_ORDER_SQL}
           AND ($3::timestamptz IS NULL OR o.created_at >= $3)
           AND o.created_at <= $2
         GROUP BY o.id, o.created_at
         HAVING MIN(e.created_at) FILTER (WHERE e.status = 'PICKED_UP') IS NOT NULL
            AND MIN(e.created_at) FILTER (WHERE e.status = 'DELIVERED') IS NOT NULL
       )
       SELECT
         ROUND(AVG(delivery_mins) FILTER (WHERE delivery_mins >= 0 AND ($1::timestamptz IS NULL OR created_at >= $1) AND created_at <= $2)::numeric, 1)::float AS cur_avg_delivery_mins,
         ROUND(AVG(delivery_mins) FILTER (WHERE delivery_mins >= 0 AND $3::timestamptz IS NOT NULL AND created_at >= $3 AND created_at < $4)::numeric, 1)::float AS prev_avg_delivery_mins
       FROM delivery_orders`,
      [curStart, curEnd, prevStart, prevEnd],
    ),
    curStart
      ? db.query(
          `WITH order_buckets AS (
             SELECT
               to_char(date_trunc('day', o.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS bucket,
               COALESCE(SUM(o.total_cents) FILTER (WHERE o.status <> 'CANCELLED'), 0)::bigint AS gmv_cents,
               COUNT(*)::int AS order_count
             FROM orders o
             WHERE ${ELIGIBLE_ORDER_SQL} AND o.created_at >= $1 AND o.created_at <= $2
             GROUP BY 1
           ),
           earning_buckets AS (
             SELECT
               to_char(date_trunc('day', re.earned_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS bucket,
               COALESCE(SUM(re.gross_cents), 0)::bigint AS rider_earnings_cents
             FROM rider_earnings re
             WHERE re.payout_status <> 'VOID' AND re.earned_at >= $1 AND re.earned_at <= $2
             GROUP BY 1
           )
           SELECT
             COALESCE(ob.bucket, eb.bucket) AS bucket,
             COALESCE(ob.gmv_cents, 0)::bigint AS gmv_cents,
             COALESCE(ob.order_count, 0)::int AS order_count,
             COALESCE(eb.rider_earnings_cents, 0)::bigint AS rider_earnings_cents
           FROM order_buckets ob
           FULL OUTER JOIN earning_buckets eb ON eb.bucket = ob.bucket
           ORDER BY 1`,
          [curStart, curEnd],
        )
      : db.query(
          `WITH bounds AS (
             SELECT MIN(o.created_at) AS min_at, MAX(o.created_at) AS max_at
             FROM orders o
             WHERE ${ELIGIBLE_ORDER_SQL} AND o.created_at <= $1
           ),
           gran AS (
             SELECT CASE
               WHEN min_at IS NULL OR EXTRACT(EPOCH FROM (max_at - min_at)) <= 90 * 86400 THEN 'day'
               WHEN EXTRACT(EPOCH FROM (max_at - min_at)) <= 540 * 86400 THEN 'week'
               ELSE 'month'
             END AS unit
             FROM bounds
           ),
           order_buckets AS (
             SELECT
               to_char(date_trunc((SELECT unit FROM gran), o.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS bucket,
               COALESCE(SUM(o.total_cents) FILTER (WHERE o.status <> 'CANCELLED'), 0)::bigint AS gmv_cents,
               COUNT(*)::int AS order_count
             FROM orders o
             WHERE ${ELIGIBLE_ORDER_SQL} AND o.created_at <= $1
             GROUP BY 1
           ),
           earning_buckets AS (
             SELECT
               to_char(date_trunc((SELECT unit FROM gran), re.earned_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS bucket,
               COALESCE(SUM(re.gross_cents), 0)::bigint AS rider_earnings_cents
             FROM rider_earnings re
             WHERE re.payout_status <> 'VOID' AND re.earned_at <= $1
             GROUP BY 1
           )
           SELECT
             COALESCE(ob.bucket, eb.bucket) AS bucket,
             COALESCE(ob.gmv_cents, 0)::bigint AS gmv_cents,
             COALESCE(ob.order_count, 0)::int AS order_count,
             COALESCE(eb.rider_earnings_cents, 0)::bigint AS rider_earnings_cents
           FROM order_buckets ob
           FULL OUTER JOIN earning_buckets eb ON eb.bucket = ob.bucket
           ORDER BY 1`,
          [curEnd],
        ),
    db.query(
      `SELECT o.status, COUNT(*)::int AS count
       FROM orders o
       WHERE ${ELIGIBLE_ORDER_SQL}
         AND ($1::timestamptz IS NULL OR o.created_at >= $1)
         AND o.created_at <= $2
       GROUP BY o.status`,
      [curStart, curEnd],
    ),
    db.query(
      `SELECT o.payment_method AS method, COUNT(*)::int AS order_count, COALESCE(SUM(o.total_cents), 0)::bigint AS revenue_cents
       FROM orders o
       WHERE o.status <> 'CANCELLED'
         AND ${ELIGIBLE_ORDER_SQL}
         AND ($1::timestamptz IS NULL OR o.created_at >= $1)
         AND o.created_at <= $2
       GROUP BY o.payment_method`,
      [curStart, curEnd],
    ),
    db.query(
      `SELECT
         r.id AS restaurant_id,
         r.name AS restaurant_name,
         r.city,
         COUNT(o.id)::int AS order_count,
         COUNT(o.id) FILTER (WHERE o.status = 'DELIVERED')::int AS delivered_count,
         COALESCE(SUM(o.total_cents) FILTER (WHERE o.status <> 'CANCELLED'), 0)::bigint AS gmv_cents,
         (SELECT ROUND(AVG(v.rating)::numeric, 1)::float FROM reviews v WHERE v.restaurant_id = r.id AND v.target_type = 'RESTAURANT') AS average_rating
       FROM restaurants r
       JOIN orders o ON o.restaurant_id = r.id
       WHERE ${ELIGIBLE_ORDER_SQL}
         AND ($1::timestamptz IS NULL OR o.created_at >= $1)
         AND o.created_at <= $2
       GROUP BY r.id, r.name, r.city
       ORDER BY gmv_cents DESC, order_count DESC, r.name ASC
       LIMIT 10`,
      [curStart, curEnd],
    ),
    db.query('SELECT verification_status, COUNT(*)::int AS count FROM rider_profiles GROUP BY verification_status'),
    db.query('SELECT availability_status, COUNT(*)::int AS count FROM rider_profiles GROUP BY availability_status'),
    db.query(
      `SELECT
         COALESCE(SUM(gross_cents) FILTER (WHERE payout_status = 'PENDING'), 0)::bigint AS pending_cents,
         COALESCE(SUM(gross_cents) FILTER (WHERE payout_status = 'APPROVED'), 0)::bigint AS approved_cents,
         COALESCE(SUM(gross_cents) FILTER (WHERE payout_status = 'PAID'), 0)::bigint AS paid_cents,
         COALESCE(SUM(gross_cents) FILTER (WHERE payout_status = 'VOID'), 0)::bigint AS void_cents
       FROM rider_earnings`,
    ),
    db.query('SELECT status, COUNT(*)::int AS count FROM support_tickets GROUP BY status'),
    db.query(
      `SELECT ROUND(AVG(EXTRACT(EPOCH FROM (resolved_at - created_at)) / 3600.0)::numeric, 1)::float AS avg_resolution_hours
       FROM support_tickets
       WHERE resolved_at IS NOT NULL
         AND ($1::timestamptz IS NULL OR resolved_at >= $1)
         AND resolved_at <= $2`,
      [curStart, curEnd],
    ),
  ]);

  const s = summaryResult.rows[0] || {};
  const curGmv = toInt(s.cur_gmv_cents);
  const prevGmv = hasComparison ? toInt(s.prev_gmv_cents) : null;
  const curDeliveredCents = toInt(s.cur_delivered_cents);
  const prevDeliveredCents = hasComparison ? toInt(s.prev_delivered_cents) : null;
  const curEligible = toInt(s.cur_eligible);
  const prevEligible = hasComparison ? toInt(s.prev_eligible) : null;
  const curNonCancelled = toInt(s.cur_non_cancelled);
  const prevNonCancelled = hasComparison ? toInt(s.prev_non_cancelled) : null;
  const curDelivered = toInt(s.cur_delivered);
  const prevDelivered = hasComparison ? toInt(s.prev_delivered) : null;
  const curCancelled = toInt(s.cur_cancelled);
  const prevCancelled = hasComparison ? toInt(s.prev_cancelled) : null;
  const curActiveRestaurants = toInt(s.cur_active_restaurants);
  const prevActiveRestaurants = hasComparison ? toInt(s.prev_active_restaurants) : null;

  const del = deliveryResult.rows[0] || {};
  const curDeliveryMins = toNullableOneDecimal(del.cur_avg_delivery_mins);
  const prevDeliveryMins = hasComparison ? toNullableOneDecimal(del.prev_avg_delivery_mins) : null;

  const rawSeries = seriesResult.rows.map((row) => ({
    bucket: String(row.bucket),
    gmvCents: toInt(row.gmv_cents),
    orderCount: toInt(row.order_count),
    riderEarningsCents: toInt(row.rider_earnings_cents),
  }));

  const series = curStart
    ? fillDailySeries(rawSeries, curStart, curEnd, (bucket) => ({
        bucket,
        gmvCents: 0,
        orderCount: 0,
        riderEarningsCents: 0,
      }))
    : rawSeries;

  const verificationCounts: Record<RiderVerificationStatus, number> = {
    DRAFT: 0,
    PENDING: 0,
    APPROVED: 0,
    REJECTED: 0,
    SUSPENDED: 0,
  };
  for (const row of riderVerificationResult.rows) {
    const key = String(row.verification_status) as RiderVerificationStatus;
    if (key in verificationCounts) verificationCounts[key] = toInt(row.count);
  }

  const availabilityCounts: Record<RiderAvailabilityStatus, number> = {
    OFFLINE: 0,
    ONLINE: 0,
    ON_DELIVERY: 0,
  };
  for (const row of riderAvailabilityResult.rows) {
    const key = String(row.availability_status) as RiderAvailabilityStatus;
    if (key in availabilityCounts) availabilityCounts[key] = toInt(row.count);
  }

  const liability = payoutLiabilityResult.rows[0] || {};

  const supportCounts: Record<SupportTicketStatus, number> = {
    OPEN: 0,
    IN_PROGRESS: 0,
    RESOLVED: 0,
    CLOSED: 0,
  };
  for (const row of supportStatusResult.rows) {
    const key = String(row.status) as SupportTicketStatus;
    if (key in supportCounts) supportCounts[key] = toInt(row.count);
  }

  const resolution = supportResolutionResult.rows[0] || {};

  return {
    range,
    generatedAt: now.toISOString(),
    kpis: {
      gmvCents: buildKpi(curGmv, prevGmv),
      deliveredGmvCents: buildKpi(curDeliveredCents, prevDeliveredCents),
      eligibleOrders: buildKpi(curEligible, prevEligible),
      averageOrderValueCents: buildKpi(
        averageCents(curGmv, curNonCancelled),
        prevGmv !== null && prevNonCancelled !== null ? averageCents(prevGmv, prevNonCancelled) : null,
      ),
      completionRatePercent: buildKpi(
        ratePercent(curDelivered, curEligible),
        prevDelivered !== null && prevEligible !== null ? ratePercent(prevDelivered, prevEligible) : null,
      ),
      cancellationRatePercent: buildKpi(
        ratePercent(curCancelled, curEligible),
        prevCancelled !== null && prevEligible !== null ? ratePercent(prevCancelled, prevEligible) : null,
      ),
      avgDeliveryMinutes: buildNullableKpi(curDeliveryMins, prevDeliveryMins),
      activeRestaurants: buildKpi(curActiveRestaurants, prevActiveRestaurants),
      unpaidStripeAbandoned: toInt(s.unpaid_abandoned),
      refundsPending: toInt(s.refunds_pending),
      refundedOrders: toInt(s.refunded_orders),
      openDisputes: toInt(s.open_disputes),
    },
    series,
    statusFunnel: normalizeStatusFunnel(funnelResult.rows),
    paymentBreakdown: normalizePaymentBreakdown(paymentResult.rows),
    restaurantLeaderboard: leaderboardResult.rows.map((row) => {
      const orderCount = toInt(row.order_count);
      const deliveredCount = toInt(row.delivered_count);
      return {
        restaurantId: String(row.restaurant_id),
        restaurantName: String(row.restaurant_name),
        city: String(row.city),
        orderCount,
        deliveredCount,
        completionRatePercent: ratePercent(deliveredCount, orderCount),
        gmvCents: toInt(row.gmv_cents),
        averageRating: toNullableOneDecimal(row.average_rating),
      };
    }),
    riderOps: {
      verificationCounts,
      availabilityCounts,
      payoutLiabilityCents: {
        pendingCents: toInt(liability.pending_cents),
        approvedCents: toInt(liability.approved_cents),
        paidCents: toInt(liability.paid_cents),
        voidCents: toInt(liability.void_cents),
      },
    },
    supportHealth: {
      statusCounts: supportCounts,
      avgResolutionHours: toNullableOneDecimal(resolution.avg_resolution_hours),
    },
  };
}
