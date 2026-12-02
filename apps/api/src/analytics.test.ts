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
    expect(toCsvCell('\tcmd')).toBe("'\tcmd");
    expect(toCsvCell(-15.5)).toBe('-15.5');
    expect(toCsvCell(null)).toBe('');
  });

  it('builds CRLF CSV tables and exports owner and admin payloads', () => {
    expect(buildCsv(['Name', 'Value'], [['A, B', 10]])).toBe('Name,Value\r\n"A, B",10');

    const ownerPayload: OwnerAnalytics = {
      range: '7d',
      generatedAt: '2026-12-02T14:30:00.000Z',
      restaurant: { id: '11111111-1111-4111-8111-111111111111', name: 'Mahbub Bistro', city: 'Kuala Lumpur', status: 'OPEN' },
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
      series: [{ bucket: '2026-12-02', revenueCents: 4500, deliveredRevenueCents: 4500, orderCount: 3, cancelledCount: 0 }],
      statusFunnel: [{ status: 'DELIVERED', count: 3 }],
      paymentBreakdown: [{ method: 'STRIPE', orderCount: 3, revenueCents: 4500 }],
      topItems: [{ menuItemId: null, itemName: '=Nasi Lemak', quantitySold: 3, revenueCents: 4500 }],
      couponImpact: { ordersWithCoupon: 1, totalDiscountCents: 200, topCoupons: [{ code: 'WELCOME10', uses: 1, discountCents: 200 }] },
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
