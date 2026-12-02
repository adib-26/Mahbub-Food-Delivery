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

export function buildCsv(
  headers: string[],
  rows: Array<Array<string | number | boolean | null | undefined>>,
): string {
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
      ['Restaurant', 'City', 'Status', 'Range', 'Generated At', 'Gross Revenue (RM)', 'Delivered Revenue (RM)', 'Eligible Orders', 'AOV (RM)', 'Completion Rate', 'Cancellation Rate', 'Avg Prep (min)', 'Total Discounts (RM)', 'Avg Rating', 'Review Count'],
      [[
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
      ]],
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
      ['Range', 'Generated At', 'Platform GMV (RM)', 'Delivered GMV (RM)', 'Eligible Orders', 'AOV (RM)', 'Completion Rate', 'Cancellation Rate', 'Avg Delivery (min)', 'Active Restaurants', 'Unpaid Stripe Abandoned'],
      [[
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
      ]],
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
