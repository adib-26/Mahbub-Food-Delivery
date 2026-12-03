import { describe, expect, it } from 'vitest';
import {
  analyticsRangeSchema,
  buildCsv,
  calculateDeltaPercent,
  fillDailySeries,
  formatAdminAnalyticsCsv,
  formatOwnerAnalyticsCsv,
  getAdminAnalytics,
  getOwnerAnalytics,
  resolveAnalyticsWindow,
  toCsvCell,
  type AdminAnalytics,
  type OwnerAnalytics,
  type Queryable,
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
    expect(toCsvCell('\tcmd')).toBe("'\tcmd");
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
        refundsPending: 1,
        refundedOrders: 2,
        openDisputes: 1,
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
    const seenParams: Array<unknown[] | undefined> = [];
    const seenSql: string[] = [];
    const db: Queryable = {
      async query<T extends Record<string, unknown>>(_text: string, values?: unknown[]) {
        seenParams.push(values);
        seenSql.push(_text);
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
    expect(seenParams[0]).toEqual(['11111111-1111-4111-8111-111111111111']);
    const orderSql = seenSql.filter((sql) => sql.includes('orders'));
    expect(orderSql.length).toBeGreaterThan(0);
    expect(orderSql.every((sql) => sql.includes('owner_assigned_at'))).toBe(true);
    expect(seenSql.some((sql) => sql.includes('FROM reviews') && sql.includes('owner_assigned_at'))).toBe(true);
    expect(result!.kpis.grossRevenueCents).toEqual({ value: 6000, previous: 3000, deltaPercent: 100 });
    expect(result!.kpis.averageOrderValueCents).toEqual({ value: 3000, previous: 1500, deltaPercent: 100 });
    expect(result!.kpis.completionRatePercent).toEqual({ value: 66.7, previous: 100, deltaPercent: -33.3 });
    expect(result!.kpis.cancellationRatePercent).toEqual({ value: 33.3, previous: 0, deltaPercent: null });
    expect(result!.kpis.avgPrepMinutes).toEqual({ value: 12.4, previous: 15.5, deltaPercent: -20 });
    expect(result!.reviews).toEqual({ averageRating: 4.7, reviewCount: 11 });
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
    expect(result!.topItems).toEqual([
      { menuItemId: 'm1', itemName: 'Nasi Lemak', quantitySold: 4, revenueCents: 4800 },
    ]);
    expect(result!.couponImpact).toEqual({
      ordersWithCoupon: 1,
      totalDiscountCents: 500,
      topCoupons: [{ code: 'MAHBUB10', uses: 1, discountCents: 500 }],
    });
  });

  it('keeps comparison deltas null for the all-time range', async () => {
    const responses: Array<Record<string, unknown>[]> = [
      [{ id: '11111111-1111-4111-8111-111111111111', name: 'Mahbub Bistro', city: 'Kuala Lumpur', status: 'OPEN' }],
      [
        {
          cur_gross_cents: 9000,
          prev_gross_cents: 0,
          cur_delivered_cents: 9000,
          prev_delivered_cents: 0,
          cur_eligible: 3,
          prev_eligible: 0,
          cur_non_cancelled: 3,
          prev_non_cancelled: 0,
          cur_delivered: 3,
          prev_delivered: 0,
          cur_cancelled: 0,
          prev_cancelled: 0,
          cur_discount_cents: 0,
          prev_discount_cents: 0,
        },
      ],
      [{ cur_avg_prep_mins: null, prev_avg_prep_mins: null }],
      [{ average_rating: null, review_count: 0 }],
      [
        {
          bucket: '2026-10-01',
          revenue_cents: 9000,
          delivered_revenue_cents: 9000,
          order_count: 3,
          cancelled_count: 0,
        },
      ],
      [],
      [],
      [],
      [{ orders_with_coupon: 0, total_discount_cents: 0 }],
      [],
    ];
    let index = 0;
    const db: Queryable = {
      async query<T extends Record<string, unknown>>() {
        return { rows: (responses[index++] || []) as T[] };
      },
    };

    const result = await getOwnerAnalytics(db, '11111111-1111-4111-8111-111111111111', 'all');
    expect(result!.kpis.grossRevenueCents).toEqual({ value: 9000, previous: null, deltaPercent: null });
    expect(result!.series).toEqual([
      { bucket: '2026-10-01', revenueCents: 9000, deliveredRevenueCents: 9000, orderCount: 3, cancelledCount: 0 },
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
          refunds_pending: 1,
          refunded_orders: 3,
          open_disputes: 1,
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
    expect(result.kpis.refundsPending).toBe(1);
    expect(result.kpis.refundedOrders).toBe(3);
    expect(result.kpis.openDisputes).toBe(1);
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
