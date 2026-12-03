import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { api, downloadAuthenticatedCsv } from './api';

export type AnalyticsRange = '7d' | '30d' | '90d' | 'all';

type OrderStatus = 'PENDING' | 'CONFIRMED' | 'PREPARING' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
type PaymentMethod = 'CASH' | 'STRIPE';
type RiderVerificationStatus = 'DRAFT' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
type RiderAvailabilityStatus = 'OFFLINE' | 'ONLINE' | 'ON_DELIVERY';
type SupportTicketStatus = 'OPEN' | 'IN_PROGRESS' | 'RESOLVED' | 'CLOSED';

type KpiMetric = {
  value: number;
  previous: number | null;
  deltaPercent: number | null;
};

type NullableKpiMetric = {
  value: number | null;
  previous: number | null;
  deltaPercent: number | null;
};

type OwnerAnalytics = {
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

type AdminAnalytics = {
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

const RANGE_OPTIONS: Array<{ value: AnalyticsRange; label: string; compareLabel: string }> = [
  { value: '7d', label: '7 days', compareLabel: 'prev 7d' },
  { value: '30d', label: '30 days', compareLabel: 'prev 30d' },
  { value: '90d', label: '90 days', compareLabel: 'prev 90d' },
  { value: 'all', label: 'All time', compareLabel: '' },
];

const STATUS_META: Record<OrderStatus, { label: string; bar: string; badge: string }> = {
  PENDING: { label: 'Pending', bar: 'bg-amber-400', badge: 'bg-amber-100 text-amber-800' },
  CONFIRMED: { label: 'Confirmed', bar: 'bg-sky-500', badge: 'bg-sky-100 text-sky-800' },
  PREPARING: { label: 'Preparing', bar: 'bg-indigo-500', badge: 'bg-indigo-100 text-indigo-800' },
  READY: { label: 'Ready', bar: 'bg-teal-500', badge: 'bg-teal-100 text-teal-800' },
  PICKED_UP: { label: 'Picked up', bar: 'bg-emerald-500', badge: 'bg-emerald-100 text-emerald-800' },
  DELIVERED: { label: 'Delivered', bar: 'bg-brand', badge: 'bg-emerald-100 text-emerald-900' },
  CANCELLED: { label: 'Cancelled', bar: 'bg-rose-400', badge: 'bg-rose-100 text-rose-800' },
};

function formatRm(cents: number): string {
  return `RM ${(cents / 100).toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatCompactRm(cents: number): string {
  const rm = cents / 100;
  if (rm >= 100_000) return `RM ${(rm / 1000).toFixed(0)}k`;
  if (rm >= 1_000) return `RM ${(rm / 1000).toFixed(1)}k`;
  return `RM ${rm.toFixed(0)}`;
}

function formatBucketLabel(bucket: string): string {
  const parsed = new Date(`${bucket}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return bucket;
  return parsed.toLocaleDateString('en-MY', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

function formatBucketFull(bucket: string): string {
  const parsed = new Date(`${bucket}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return bucket;
  return parsed.toLocaleDateString('en-MY', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unable to load analytics right now.';
}

function compareLabelFor(range: AnalyticsRange): string {
  return RANGE_OPTIONS.find((item) => item.value === range)?.compareLabel || '';
}

function RangeToolbar({
  range,
  onRangeChange,
  onRefresh,
  onExport,
  refreshing,
  exporting,
  generatedAt,
}: {
  range: AnalyticsRange;
  onRangeChange: (next: AnalyticsRange) => void;
  onRefresh: () => void;
  onExport: () => void;
  refreshing: boolean;
  exporting: boolean;
  generatedAt?: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-white p-3 shadow-sm ring-1 ring-slate-200">
      <div className="flex flex-wrap items-center gap-3">
        <div className="inline-flex rounded-xl bg-cream p-1" role="group" aria-label="Analytics date range">
          {RANGE_OPTIONS.map((option) => {
            const active = range === option.value;
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                onClick={() => onRangeChange(option.value)}
                className={`rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                  active ? 'bg-brand text-white shadow-sm' : 'text-slate-600 hover:text-ink'
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>
        {generatedAt && (
          <span className="text-xs text-slate-500">
            Updated {new Date(generatedAt).toLocaleTimeString('en-MY', { hour: 'numeric', minute: '2-digit' })}
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing}
          className="rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-bold text-ink transition hover:bg-slate-50 disabled:opacity-60"
        >
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </button>
        <button
          type="button"
          onClick={onExport}
          disabled={exporting}
          className="rounded-xl bg-ink px-3.5 py-2 text-xs font-bold text-white transition hover:bg-slate-800 disabled:opacity-60"
        >
          {exporting ? 'Exporting…' : 'Export CSV'}
        </button>
      </div>
    </div>
  );
}

function DeltaPill({
  metric,
  compareLabel,
  invertTrend = false,
}: {
  metric: KpiMetric | NullableKpiMetric;
  compareLabel: string;
  invertTrend?: boolean;
}) {
  if (!compareLabel) return null;

  if (metric.value !== null && metric.previous === 0 && metric.value > 0) {
    return (
      <span className="inline-flex items-center rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-bold text-emerald-700">
        New vs {compareLabel}
      </span>
    );
  }

  if (metric.deltaPercent === null) {
    return (
      <span className="inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-500">
        No prior data
      </span>
    );
  }

  const delta = metric.deltaPercent;
  const isFlat = delta === 0;
  const isPositiveOutcome = invertTrend ? delta < 0 : delta > 0;
  const tone = isFlat
    ? 'bg-slate-100 text-slate-600'
    : isPositiveOutcome
      ? 'bg-emerald-50 text-emerald-700'
      : 'bg-rose-50 text-rose-700';
  const arrow = isFlat ? '→' : delta > 0 ? '▲' : '▼';

  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold tabular-nums ${tone}`}>
      <span aria-hidden="true">{arrow}</span>
      {delta > 0 ? `+${delta.toFixed(1)}%` : `${delta.toFixed(1)}%`} vs {compareLabel}
    </span>
  );
}

function KpiCard({
  label,
  value,
  note,
  metric,
  compareLabel,
  invertTrend = false,
  accent = false,
}: {
  label: string;
  value: string;
  note: string;
  metric?: KpiMetric | NullableKpiMetric;
  compareLabel: string;
  invertTrend?: boolean;
  accent?: boolean;
}) {
  return (
    <article
      className={`rounded-2xl p-5 shadow-sm ring-1 ${
        accent ? 'bg-ink text-white ring-ink' : 'bg-white text-ink ring-slate-200'
      }`}
    >
      <p className={`text-xs font-bold uppercase tracking-[.14em] ${accent ? 'text-emerald-200' : 'text-slate-500'}`}>
        {label}
      </p>
      <p className="mt-2 text-2xl font-black tracking-tight tabular-nums sm:text-3xl">{value}</p>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <p className={`text-xs ${accent ? 'text-slate-300' : 'text-slate-500'}`}>{note}</p>
        {metric && <DeltaPill metric={metric} compareLabel={compareLabel} invertTrend={invertTrend} />}
      </div>
    </article>
  );
}

type TimelinePoint = {
  bucket: string;
  primaryCents: number;
  orderCount: number;
  secondaryLabel?: string;
  secondaryValue?: string;
};

function TimelineChart({
  title,
  subtitle,
  primaryLabel,
  points,
}: {
  title: string;
  subtitle: string;
  primaryLabel: string;
  points: TimelinePoint[];
}) {
  const [mode, setMode] = useState<'revenue' | 'orders'>('revenue');
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const gradientId = useId();

  const effectiveIndex = useMemo(() => {
    if (points.length === 0) return null;
    if (activeIndex !== null && activeIndex >= 0 && activeIndex < points.length) return activeIndex;
    return points.length - 1;
  }, [activeIndex, points.length]);

  const activePoint = effectiveIndex !== null ? points[effectiveIndex] : null;
  const values = points.map((p) => (mode === 'revenue' ? p.primaryCents : p.orderCount));
  const maxVal = Math.max(1, ...values);

  const width = 760;
  const height = 240;
  const padLeft = 64;
  const padRight = 20;
  const padTop = 18;
  const padBottom = 34;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const coords = points.map((point, index) => {
    const val = mode === 'revenue' ? point.primaryCents : point.orderCount;
    const x = points.length === 1 ? padLeft + plotW / 2 : padLeft + (index / (points.length - 1)) * plotW;
    const y = padTop + plotH - (val / maxVal) * plotH;
    return { x, y, val, point };
  });

  const linePath = coords.map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ');
  const areaPath =
    coords.length > 0
      ? `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${(padTop + plotH).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`
      : '';

  const tickCount = 4;
  const yTicks = Array.from({ length: tickCount + 1 }, (_, i) => {
    const ratio = i / tickCount;
    const val = Math.round(maxVal * (1 - ratio));
    const y = padTop + ratio * plotH;
    return { y, label: mode === 'revenue' ? formatCompactRm(val) : String(val) };
  });

  const xLabelStep = Math.max(1, Math.ceil(points.length / 7));
  const barWidth = Math.max(4, Math.min(28, (plotW / Math.max(1, points.length)) * 0.56));

  return (
    <section className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Performance trend</p>
          <h3 className="mt-1 text-xl font-black text-ink">{title}</h3>
          <p className="mt-1 text-sm text-slate-500">{subtitle}</p>
        </div>
        <div className="inline-flex rounded-xl bg-cream p-1" role="group" aria-label="Chart metric">
          <button
            type="button"
            aria-pressed={mode === 'revenue'}
            onClick={() => setMode('revenue')}
            className={`rounded-lg px-3 py-1.5 text-xs font-bold transition ${
              mode === 'revenue' ? 'bg-brand text-white shadow-sm' : 'text-slate-600 hover:text-ink'
            }`}
          >
            {primaryLabel}
          </button>
          <button
            type="button"
            aria-pressed={mode === 'orders'}
            onClick={() => setMode('orders')}
            className={`rounded-lg px-3 py-1.5 text-xs font-bold transition ${
              mode === 'orders' ? 'bg-brand text-white shadow-sm' : 'text-slate-600 hover:text-ink'
            }`}
          >
            Orders
          </button>
        </div>
      </div>

      {activePoint && (
        <div className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-2 rounded-2xl bg-cream px-4 py-3 text-sm">
          <div>
            <span className="text-xs font-bold uppercase tracking-wider text-slate-500">Period </span>
            <strong className="ml-1 text-ink">{formatBucketFull(activePoint.bucket)}</strong>
          </div>
          <div className="tabular-nums">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-500">{primaryLabel} </span>
            <strong className="ml-1 text-brand">{formatRm(activePoint.primaryCents)}</strong>
          </div>
          <div className="tabular-nums">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-500">Orders </span>
            <strong className="ml-1 text-ink">{activePoint.orderCount}</strong>
          </div>
          {activePoint.secondaryLabel && activePoint.secondaryValue && (
            <div className="tabular-nums">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-500">{activePoint.secondaryLabel} </span>
              <strong className="ml-1 text-ink">{activePoint.secondaryValue}</strong>
            </div>
          )}
        </div>
      )}

      {points.length === 0 ? (
        <div className="mt-5 rounded-2xl border border-dashed border-slate-300 bg-slate-50 px-6 py-12 text-center text-sm text-slate-500">
          No orders recorded in this window yet.
        </div>
      ) : (
        <div className="mt-4 overflow-x-auto">
          <svg
            viewBox={`0 0 ${width} ${height}`}
            className="h-60 w-full min-w-[520px] select-none"
            role="img"
            aria-label={`${title} showing ${mode === 'revenue' ? primaryLabel : 'order volume'} over ${points.length} periods`}
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#1e6b4d" stopOpacity="0.24" />
                <stop offset="100%" stopColor="#1e6b4d" stopOpacity="0.02" />
              </linearGradient>
            </defs>

            {yTicks.map((tick, idx) => (
              <g key={idx}>
                <line
                  x1={padLeft}
                  x2={width - padRight}
                  y1={tick.y}
                  y2={tick.y}
                  stroke="#e2e8f0"
                  strokeDasharray={idx === tickCount ? undefined : '4 4'}
                />
                <text
                  x={padLeft - 10}
                  y={tick.y + 4}
                  textAnchor="end"
                  className="fill-slate-400 text-[11px] font-semibold"
                >
                  {tick.label}
                </text>
              </g>
            ))}

            {mode === 'revenue' ? (
              <>
                {coords.length > 1 && <path d={areaPath} fill={`url(#${gradientId})`} />}
                {coords.length > 1 && (
                  <path
                    d={linePath}
                    fill="none"
                    stroke="#1e6b4d"
                    strokeWidth="2.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                )}
                {coords.length === 1 && (
                  <rect
                    x={coords[0].x - barWidth / 2}
                    y={coords[0].y}
                    width={barWidth}
                    height={Math.max(2, padTop + plotH - coords[0].y)}
                    rx="6"
                    fill="#1e6b4d"
                  />
                )}
              </>
            ) : (
              coords.map((c, index) => (
                <rect
                  key={c.point.bucket}
                  x={c.x - barWidth / 2}
                  y={c.y}
                  width={barWidth}
                  height={Math.max(2, padTop + plotH - c.y)}
                  rx="5"
                  fill={effectiveIndex === index ? '#1e6b4d' : '#94c5af'}
                />
              ))
            )}

            {coords.map((c, index) => {
              const isSelected = effectiveIndex === index;
              const showLabel = index === 0 || index === coords.length - 1 || index % xLabelStep === 0;
              return (
                <g key={c.point.bucket}>
                  {isSelected && (
                    <line
                      x1={c.x}
                      x2={c.x}
                      y1={padTop}
                      y2={padTop + plotH}
                      stroke="#1e6b4d"
                      strokeOpacity="0.28"
                      strokeDasharray="3 3"
                    />
                  )}
                  <circle
                    cx={c.x}
                    cy={c.y}
                    r={isSelected ? 5.5 : 3.2}
                    fill={isSelected ? '#1e6b4d' : '#ffffff'}
                    stroke="#1e6b4d"
                    strokeWidth={isSelected ? 2.5 : 2}
                  />
                  <rect
                    x={c.x - Math.max(10, plotW / Math.max(1, coords.length) / 2)}
                    y={padTop}
                    width={Math.max(20, plotW / Math.max(1, coords.length))}
                    height={plotH}
                    fill="transparent"
                    tabIndex={0}
                    role="button"
                    aria-label={`${formatBucketFull(c.point.bucket)}: ${formatRm(c.point.primaryCents)}, ${c.point.orderCount} orders`}
                    onMouseEnter={() => setActiveIndex(index)}
                    onFocus={() => setActiveIndex(index)}
                    onClick={() => setActiveIndex(index)}
                    className="cursor-pointer outline-none"
                  />
                  {showLabel && (
                    <text
                      x={c.x}
                      y={height - 10}
                      textAnchor="middle"
                      className="fill-slate-500 text-[11px] font-semibold"
                    >
                      {formatBucketLabel(c.point.bucket)}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        </div>
      )}
    </section>
  );
}

function OrderFunnelChart({ funnel }: { funnel: Array<{ status: OrderStatus; count: number }> }) {
  const total = funnel.reduce((sum, item) => sum + item.count, 0);
  const maxCount = Math.max(1, ...funnel.map((item) => item.count));

  return (
    <section className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200 sm:p-6">
      <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Order lifecycle</p>
      <h3 className="mt-1 text-xl font-black text-ink">Status funnel</h3>
      <p className="mt-1 text-sm text-slate-500">Distribution of eligible orders across every fulfillment stage.</p>
      <div className="mt-5 space-y-3">
        {funnel.map((row) => {
          const meta = STATUS_META[row.status];
          const share = total > 0 ? Math.round((row.count * 1000) / total) / 10 : 0;
          const widthPercent = row.count === 0 ? 0 : Math.max(4, Math.round((row.count / maxCount) * 100));
          return (
            <div key={row.status}>
              <div className="mb-1 flex items-center justify-between text-xs">
                <span className={`rounded-full px-2.5 py-0.5 font-bold ${meta.badge}`}>{meta.label}</span>
                <span className="font-bold text-ink tabular-nums">
                  {row.count} <span className="font-normal text-slate-400">({share.toFixed(1)}%)</span>
                </span>
              </div>
              <div className="h-2.5 overflow-hidden rounded-full bg-slate-100">
                <div className={`h-full rounded-full transition-all ${meta.bar}`} style={{ width: `${widthPercent}%` }} />
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function PaymentSplitBar({ breakdown }: { breakdown: Array<{ method: PaymentMethod; orderCount: number; revenueCents: number }> }) {
  const totalOrders = breakdown.reduce((sum, row) => sum + row.orderCount, 0);
  const totalRevenue = breakdown.reduce((sum, row) => sum + row.revenueCents, 0);
  const stripe = breakdown.find((row) => row.method === 'STRIPE') || { method: 'STRIPE', orderCount: 0, revenueCents: 0 };
  const cash = breakdown.find((row) => row.method === 'CASH') || { method: 'CASH', orderCount: 0, revenueCents: 0 };
  const stripeShare = totalRevenue > 0 ? Math.round((stripe.revenueCents * 1000) / totalRevenue) / 10 : 0;
  const cashShare = totalRevenue > 0 ? Math.max(0, Math.round((100 - stripeShare) * 10) / 10) : 0;

  return (
    <section className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200 sm:p-6">
      <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Payment mix</p>
      <h3 className="mt-1 text-xl font-black text-ink">Stripe Checkout vs Cash</h3>
      <p className="mt-1 text-sm text-slate-500">Share of non-cancelled revenue and orders by payment method.</p>

      <div className="mt-5 h-4 overflow-hidden rounded-full bg-slate-100" aria-label="Payment split chart">
        {totalRevenue > 0 && (
          <div className="flex h-full w-full">
            <div className="bg-brand transition-all" style={{ width: `${stripeShare}%` }} />
            <div className="bg-slate-400 transition-all" style={{ width: `${cashShare}%` }} />
          </div>
        )}
      </div>

      <div className="mt-5 grid gap-3 sm:grid-cols-2">
        <div className="rounded-2xl bg-emerald-50/70 p-4 ring-1 ring-emerald-100">
          <div className="flex items-center justify-between">
            <span className="text-xs font-black uppercase tracking-wider text-brand">Stripe Checkout</span>
            <span className="text-xs font-bold text-brand tabular-nums">{stripeShare.toFixed(1)}%</span>
          </div>
          <p className="mt-2 text-xl font-black text-ink tabular-nums">{formatRm(stripe.revenueCents)}</p>
          <p className="mt-0.5 text-xs text-slate-600 tabular-nums">{stripe.orderCount} paid order{stripe.orderCount === 1 ? '' : 's'}</p>
        </div>
        <div className="rounded-2xl bg-slate-50 p-4 ring-1 ring-slate-200">
          <div className="flex items-center justify-between">
            <span className="text-xs font-black uppercase tracking-wider text-slate-600">Cash on delivery</span>
            <span className="text-xs font-bold text-slate-600 tabular-nums">{cashShare.toFixed(1)}%</span>
          </div>
          <p className="mt-2 text-xl font-black text-ink tabular-nums">{formatRm(cash.revenueCents)}</p>
          <p className="mt-0.5 text-xs text-slate-600 tabular-nums">{cash.orderCount} order{cash.orderCount === 1 ? '' : 's'}</p>
        </div>
      </div>

      {totalOrders === 0 && (
        <p className="mt-4 text-xs text-slate-500">No non-cancelled orders in this period yet.</p>
      )}
    </section>
  );
}

function AnalyticsSkeleton() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Loading analytics">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="h-32 animate-pulse rounded-2xl bg-white p-5 ring-1 ring-slate-200">
            <div className="h-3 w-24 rounded bg-slate-200" />
            <div className="mt-4 h-8 w-36 rounded bg-slate-200" />
            <div className="mt-4 h-3 w-28 rounded bg-slate-100" />
          </div>
        ))}
      </div>
      <div className="h-80 animate-pulse rounded-3xl bg-white p-6 ring-1 ring-slate-200" />
    </div>
  );
}

export function OwnerAnalyticsPanel({ restaurantId }: { restaurantId: string }) {
  const [range, setRange] = useState<AnalyticsRange>('30d');
  const [data, setData] = useState<OwnerAnalytics | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');
  const requestSeq = useRef(0);

  const load = useCallback(
    async (selectedRange: AnalyticsRange, background = false) => {
      const seq = ++requestSeq.current;
      if (background) setRefreshing(true);
      else setLoading(true);
      setError('');
      try {
        const params = new URLSearchParams({ restaurantId, range: selectedRange });
        const response = await api<OwnerAnalytics>(`/owner/analytics?${params.toString()}`);
        if (seq !== requestSeq.current) return;
        setData(response);
      } catch (requestError) {
        if (seq !== requestSeq.current) return;
        setError(errorMessage(requestError));
      } finally {
        if (seq === requestSeq.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [restaurantId],
  );

  useEffect(() => {
    void load(range);
  }, [load, range]);

  async function handleExport() {
    setExporting(true);
    setError('');
    try {
      const params = new URLSearchParams({ restaurantId, range });
      await downloadAuthenticatedCsv(
        `/owner/analytics/export?${params.toString()}`,
        `mahbub-owner-analytics-${range}.csv`,
      );
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setExporting(false);
    }
  }

  const compareLabel = compareLabelFor(range);

  return (
    <div className="space-y-6">
      <RangeToolbar
        range={range}
        onRangeChange={setRange}
        onRefresh={() => void load(range, true)}
        onExport={() => void handleExport()}
        refreshing={refreshing}
        exporting={exporting}
        generatedAt={data?.generatedAt}
      />

      {error && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-red-50 p-4 text-sm text-red-700" role="alert">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => void load(range)}
            className="rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-bold text-red-700 hover:bg-red-50"
          >
            Retry
          </button>
        </div>
      )}

      {loading && !data ? (
        <AnalyticsSkeleton />
      ) : !data ? (
        <div className="rounded-3xl border border-dashed border-slate-300 bg-white px-6 py-16 text-center">
          <p className="text-lg font-black text-ink">Analytics unavailable</p>
          <p className="mt-2 text-sm text-slate-500">Refresh to try loading performance metrics for this restaurant.</p>
        </div>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <KpiCard
              label="Gross revenue"
              value={formatRm(data.kpis.grossRevenueCents.value)}
              note={`Delivered: ${formatRm(data.kpis.deliveredRevenueCents.value)}`}
              metric={data.kpis.grossRevenueCents}
              compareLabel={compareLabel}
              accent
            />
            <KpiCard
              label="Eligible orders"
              value={String(data.kpis.eligibleOrders.value)}
              note={`Completion: ${data.kpis.completionRatePercent.value.toFixed(1)}%`}
              metric={data.kpis.eligibleOrders}
              compareLabel={compareLabel}
            />
            <KpiCard
              label="Average order value"
              value={formatRm(data.kpis.averageOrderValueCents.value)}
              note="Across non-cancelled orders"
              metric={data.kpis.averageOrderValueCents}
              compareLabel={compareLabel}
            />
            <KpiCard
              label="Avg kitchen prep"
              value={data.kpis.avgPrepMinutes.value === null ? '—' : `${data.kpis.avgPrepMinutes.value.toFixed(1)} min`}
              note="Confirmed to Ready"
              metric={data.kpis.avgPrepMinutes}
              compareLabel={compareLabel}
              invertTrend
            />
            <KpiCard
              label="Cancellation rate"
              value={`${data.kpis.cancellationRatePercent.value.toFixed(1)}%`}
              note="Share of eligible orders"
              metric={data.kpis.cancellationRatePercent}
              compareLabel={compareLabel}
              invertTrend
            />
            <KpiCard
              label="Customer rating"
              value={data.reviews.averageRating === null ? '—' : `${data.reviews.averageRating.toFixed(1)} ★`}
              note={`${data.reviews.reviewCount} review${data.reviews.reviewCount === 1 ? '' : 's'} in range`}
              compareLabel=""
            />
          </div>

          <TimelineChart
            title={`${data.restaurant.name} revenue & order volume`}
            subtitle="Excludes unpaid Stripe drafts. Hover or focus any point to inspect exact daily figures."
            primaryLabel="Revenue (RM)"
            points={data.series.map((point) => ({
              bucket: point.bucket,
              primaryCents: point.revenueCents,
              orderCount: point.orderCount,
              secondaryLabel: 'Delivered',
              secondaryValue: formatRm(point.deliveredRevenueCents),
            }))}
          />

          <div className="grid gap-6 lg:grid-cols-2">
            <OrderFunnelChart funnel={data.statusFunnel} />
            <PaymentSplitBar breakdown={data.paymentBreakdown} />
          </div>

          <div className="grid gap-6 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
            <section className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200 sm:p-6">
              <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Menu performance</p>
              <h3 className="mt-1 text-xl font-black text-ink">Top-selling items</h3>
              <p className="mt-1 text-sm text-slate-500">Ranked by non-cancelled item revenue in the selected range.</p>

              {data.topItems.length === 0 ? (
                <p className="mt-5 rounded-2xl border border-dashed border-slate-200 bg-slate-50 p-6 text-sm text-slate-500">
                  No menu items sold in this period yet.
                </p>
              ) : (
                <div className="mt-5 space-y-3.5">
                  {data.topItems.map((item, idx) => {
                    const topRevenue = Math.max(1, data.topItems[0].revenueCents);
                    const pct = Math.max(6, Math.round((item.revenueCents / topRevenue) * 100));
                    return (
                      <div key={`${item.menuItemId || item.itemName}-${idx}`}>
                        <div className="mb-1 flex items-baseline justify-between gap-3 text-sm">
                          <p className="truncate font-bold text-ink">
                            <span className="mr-2 text-xs font-black text-slate-400">#{idx + 1}</span>
                            {item.itemName}
                          </p>
                          <p className="shrink-0 font-black text-brand tabular-nums">
                            {formatRm(item.revenueCents)}{' '}
                            <span className="text-xs font-semibold text-slate-500">· {item.quantitySold} sold</span>
                          </p>
                        </div>
                        <div className="h-2 overflow-hidden rounded-full bg-slate-100">
                          <div className="h-full rounded-full bg-brand" style={{ width: `${pct}%` }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200 sm:p-6">
              <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Promotions</p>
              <h3 className="mt-1 text-xl font-black text-ink">Coupon & discount impact</h3>
              <p className="mt-1 text-sm text-slate-500">Total discounts granted on non-cancelled orders.</p>

              <div className="mt-5 grid grid-cols-2 gap-3">
                <div className="rounded-2xl bg-cream p-4">
                  <p className="text-xs font-bold uppercase tracking-wider text-slate-500">Total discounts</p>
                  <p className="mt-1 text-xl font-black text-ink tabular-nums">
                    {formatRm(data.couponImpact.totalDiscountCents)}
                  </p>
                </div>
                <div className="rounded-2xl bg-cream p-4">
                  <p className="text-xs font-bold uppercase tracking-wider text-slate-500">Discounted orders</p>
                  <p className="mt-1 text-xl font-black text-ink tabular-nums">
                    {data.couponImpact.ordersWithCoupon}
                  </p>
                </div>
              </div>

              <div className="mt-5">
                <p className="text-xs font-bold uppercase tracking-wider text-slate-500">Top redeemed codes</p>
                {data.couponImpact.topCoupons.length === 0 ? (
                  <p className="mt-2 rounded-xl bg-slate-50 p-4 text-xs text-slate-500">
                    No coupon codes redeemed in this window.
                  </p>
                ) : (
                  <ul className="mt-2 divide-y divide-slate-100 rounded-2xl border border-slate-200 px-4">
                    {data.couponImpact.topCoupons.map((coupon) => (
                      <li key={coupon.code} className="flex items-center justify-between py-2.5 text-sm">
                        <span className="font-mono text-xs font-black text-ink">{coupon.code}</span>
                        <span className="text-xs font-bold text-slate-600 tabular-nums">
                          {coupon.uses}× · {formatRm(coupon.discountCents)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          </div>
        </>
      )}
    </div>
  );
}

export function AuthorityAnalyticsPanel() {
  const [range, setRange] = useState<AnalyticsRange>('30d');
  const [data, setData] = useState<AdminAnalytics | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');
  const requestSeq = useRef(0);

  const load = useCallback(async (selectedRange: AnalyticsRange, background = false) => {
    const seq = ++requestSeq.current;
    if (background) setRefreshing(true);
    else setLoading(true);
    setError('');
    try {
      const response = await api<AdminAnalytics>(`/admin/analytics?range=${selectedRange}`);
      if (seq !== requestSeq.current) return;
      setData(response);
    } catch (requestError) {
      if (seq !== requestSeq.current) return;
      setError(errorMessage(requestError));
    } finally {
      if (seq === requestSeq.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void load(range);
  }, [load, range]);

  async function handleExport() {
    setExporting(true);
    setError('');
    try {
      await downloadAuthenticatedCsv(
        `/admin/analytics/export?range=${range}`,
        `mahbub-platform-analytics-${range}.csv`,
      );
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setExporting(false);
    }
  }

  const compareLabel = compareLabelFor(range);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-sm font-bold uppercase tracking-[.18em] text-brand">Platform intelligence</p>
          <h1 className="mt-2 text-3xl font-black tracking-tight sm:text-4xl">Platform analytics</h1>
          <p className="mt-2 max-w-2xl text-slate-500">
            Real-time marketplace GMV, delivery performance, restaurant leaderboard, rider payout liability, and support backlog.
          </p>
        </div>
      </div>

      <RangeToolbar
        range={range}
        onRangeChange={setRange}
        onRefresh={() => void load(range, true)}
        onExport={() => void handleExport()}
        refreshing={refreshing}
        exporting={exporting}
        generatedAt={data?.generatedAt}
      />

      {error && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-red-50 p-4 text-sm text-red-700" role="alert">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => void load(range)}
            className="rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-bold text-red-700 hover:bg-red-50"
          >
            Retry
          </button>
        </div>
      )}

      {loading && !data ? (
        <AnalyticsSkeleton />
      ) : !data ? (
        <div className="rounded-3xl border border-dashed border-slate-300 bg-white px-6 py-16 text-center">
          <p className="text-lg font-black text-ink">Platform analytics unavailable</p>
          <p className="mt-2 text-sm text-slate-500">Click Refresh to retry loading platform metrics.</p>
        </div>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <KpiCard
              label="Platform GMV"
              value={formatRm(data.kpis.gmvCents.value)}
              note={`Delivered: ${formatRm(data.kpis.deliveredGmvCents.value)}`}
              metric={data.kpis.gmvCents}
              compareLabel={compareLabel}
              accent
            />
            <KpiCard
              label="Eligible orders"
              value={String(data.kpis.eligibleOrders.value)}
              note={`AOV: ${formatRm(data.kpis.averageOrderValueCents.value)}`}
              metric={data.kpis.eligibleOrders}
              compareLabel={compareLabel}
            />
            <KpiCard
              label="Completion rate"
              value={`${data.kpis.completionRatePercent.value.toFixed(1)}%`}
              note={`Cancelled: ${data.kpis.cancellationRatePercent.value.toFixed(1)}%`}
              metric={data.kpis.completionRatePercent}
              compareLabel={compareLabel}
            />
            <KpiCard
              label="Avg delivery time"
              value={data.kpis.avgDeliveryMinutes.value === null ? '—' : `${data.kpis.avgDeliveryMinutes.value.toFixed(1)} min`}
              note="Picked up to Delivered"
              metric={data.kpis.avgDeliveryMinutes}
              compareLabel={compareLabel}
              invertTrend
            />
            <KpiCard
              label="Active restaurants"
              value={String(data.kpis.activeRestaurants.value)}
              note="Restaurants with orders in range"
              metric={data.kpis.activeRestaurants}
              compareLabel={compareLabel}
            />
            <KpiCard
              label="Unsettled rider payouts"
              value={formatRm(data.riderOps.payoutLiabilityCents.pendingCents + data.riderOps.payoutLiabilityCents.approvedCents)}
              note={`Paid to date: ${formatRm(data.riderOps.payoutLiabilityCents.paidCents)}`}
              compareLabel=""
            />
            <KpiCard
              label="Open support cases"
              value={String(data.supportHealth.statusCounts.OPEN + data.supportHealth.statusCounts.IN_PROGRESS)}
              note={
                data.supportHealth.avgResolutionHours === null
                  ? 'No resolved cases in range'
                  : `Avg resolution: ${data.supportHealth.avgResolutionHours.toFixed(1)}h`
              }
              compareLabel=""
            />
            <KpiCard
              label="Abandoned Stripe drafts"
              value={String(data.kpis.unpaidStripeAbandoned)}
              note="Unpaid sessions excluded from GMV"
              compareLabel=""
            />
            <KpiCard
              label="Refunds in progress"
              value={String(data.kpis.refundsPending)}
              note="Card refunds Stripe has not confirmed"
              compareLabel=""
            />
            <KpiCard
              label="Refunded card orders"
              value={String(data.kpis.refundedOrders)}
              note="Full and partial refunds in this range"
              compareLabel=""
            />
            <KpiCard
              label="Open card disputes"
              value={String(data.kpis.openDisputes)}
              note="Disputes still waiting on a response or review"
              compareLabel=""
            />
          </div>

          <TimelineChart
            title="Marketplace GMV & order volume"
            subtitle="Daily platform totals excluding unpaid Stripe sessions. Focus or hover any point for exact figures."
            primaryLabel="GMV (RM)"
            points={data.series.map((point) => ({
              bucket: point.bucket,
              primaryCents: point.gmvCents,
              orderCount: point.orderCount,
              secondaryLabel: 'Rider earnings',
              secondaryValue: formatRm(point.riderEarningsCents),
            }))}
          />

          <div className="grid gap-6 lg:grid-cols-2">
            <OrderFunnelChart funnel={data.statusFunnel} />
            <PaymentSplitBar breakdown={data.paymentBreakdown} />
          </div>

          <section className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200 sm:p-6">
            <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Marketplace supply</p>
            <h3 id="restaurant-leaderboard-caption" className="mt-1 text-xl font-black text-ink">
              Restaurant leaderboard
            </h3>
            <p className="mt-1 text-sm text-slate-500">Top 10 restaurants ranked by non-cancelled GMV in the selected range.</p>

            {data.restaurantLeaderboard.length === 0 ? (
              <p className="mt-5 rounded-2xl border border-dashed border-slate-200 bg-slate-50 p-6 text-sm text-slate-500">
                No restaurant order activity in this period yet.
              </p>
            ) : (
              <div
                tabIndex={0}
                role="region"
                aria-labelledby="restaurant-leaderboard-caption"
                className="analytics-table-region mt-5 rounded-2xl border border-slate-200"
              >
                <table className="analytics-table text-sm">
                  <caption className="sr-only">Top 10 restaurants by GMV</caption>
                  <thead>
                    <tr className="bg-slate-50 text-left text-xs font-bold uppercase tracking-wider text-slate-500">
                      <th scope="col" className="px-4 py-3">Restaurant</th>
                      <th scope="col" className="px-4 py-3">City</th>
                      <th scope="col" className="px-4 py-3 text-right">Orders</th>
                      <th scope="col" className="px-4 py-3 text-right">Delivered</th>
                      <th scope="col" className="px-4 py-3 text-right">Completion</th>
                      <th scope="col" className="px-4 py-3 text-right">GMV</th>
                      <th scope="col" className="px-4 py-3 text-right">Rating</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.restaurantLeaderboard.map((entry, idx) => (
                      <tr key={entry.restaurantId} className="hover:bg-cream/60">
                        <th scope="row" className="px-4 py-3 text-left font-black text-ink">
                          <span className="mr-2 text-xs font-bold text-slate-400">#{idx + 1}</span>
                          {entry.restaurantName}
                        </th>
                        <td data-label="City" className="px-4 py-3 text-slate-600">{entry.city}</td>
                        <td data-label="Orders" className="px-4 py-3 text-right font-semibold tabular-nums">{entry.orderCount}</td>
                        <td data-label="Delivered" className="px-4 py-3 text-right font-semibold tabular-nums">{entry.deliveredCount}</td>
                        <td data-label="Completion" className="px-4 py-3 text-right font-bold tabular-nums">{entry.completionRatePercent.toFixed(1)}%</td>
                        <td data-label="GMV" className="px-4 py-3 text-right font-black text-brand tabular-nums">{formatRm(entry.gmvCents)}</td>
                        <td data-label="Rating" className="px-4 py-3 text-right font-semibold tabular-nums">
                          {entry.averageRating === null ? '—' : `${entry.averageRating.toFixed(1)} ★`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <div className="grid gap-6 lg:grid-cols-2">
            <section className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200 sm:p-6">
              <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Fleet & settlement</p>
              <h3 className="mt-1 text-xl font-black text-ink">Rider operations snapshot</h3>
              <p className="mt-1 text-sm text-slate-500">Live verification funnel, fleet availability, and payout ledger totals.</p>

              <div className="mt-5 grid grid-cols-3 gap-2.5 text-center sm:grid-cols-5">
                {(['PENDING', 'APPROVED', 'DRAFT', 'REJECTED', 'SUSPENDED'] as const).map((status) => (
                  <div key={status} className="rounded-2xl bg-slate-50 p-3">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">{status}</p>
                    <p className="mt-1 text-xl font-black text-ink tabular-nums">
                      {data.riderOps.verificationCounts[status]}
                    </p>
                  </div>
                ))}
              </div>

              <div className="mt-4 flex flex-wrap gap-2 text-xs font-bold">
                <span className="rounded-full bg-emerald-100 px-3 py-1 text-emerald-800 tabular-nums">
                  Online: {data.riderOps.availabilityCounts.ONLINE}
                </span>
                <span className="rounded-full bg-amber-100 px-3 py-1 text-amber-800 tabular-nums">
                  On delivery: {data.riderOps.availabilityCounts.ON_DELIVERY}
                </span>
                <span className="rounded-full bg-slate-100 px-3 py-1 text-slate-700 tabular-nums">
                  Offline: {data.riderOps.availabilityCounts.OFFLINE}
                </span>
              </div>

              <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-2xl bg-amber-50 p-3">
                  <p className="text-[11px] font-bold text-amber-800">Pending</p>
                  <p className="mt-1 text-sm font-black text-ink tabular-nums">{formatRm(data.riderOps.payoutLiabilityCents.pendingCents)}</p>
                </div>
                <div className="rounded-2xl bg-sky-50 p-3">
                  <p className="text-[11px] font-bold text-sky-800">Approved</p>
                  <p className="mt-1 text-sm font-black text-ink tabular-nums">{formatRm(data.riderOps.payoutLiabilityCents.approvedCents)}</p>
                </div>
                <div className="rounded-2xl bg-emerald-50 p-3">
                  <p className="text-[11px] font-bold text-emerald-800">Paid</p>
                  <p className="mt-1 text-sm font-black text-ink tabular-nums">{formatRm(data.riderOps.payoutLiabilityCents.paidCents)}</p>
                </div>
                <div className="rounded-2xl bg-slate-100 p-3">
                  <p className="text-[11px] font-bold text-slate-600">Void</p>
                  <p className="mt-1 text-sm font-black text-ink tabular-nums">{formatRm(data.riderOps.payoutLiabilityCents.voidCents)}</p>
                </div>
              </div>
            </section>

            <section className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200 sm:p-6">
              <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Customer care</p>
              <h3 className="mt-1 text-xl font-black text-ink">Support desk health</h3>
              <p className="mt-1 text-sm text-slate-500">Current ticket backlog and average resolution speed in the selected range.</p>

              <div className="mt-5 grid grid-cols-2 gap-3">
                {([
                  ['OPEN', 'Open', 'bg-amber-50 text-amber-800'],
                  ['IN_PROGRESS', 'In progress', 'bg-sky-50 text-sky-800'],
                  ['RESOLVED', 'Resolved', 'bg-emerald-50 text-emerald-800'],
                  ['CLOSED', 'Closed', 'bg-slate-100 text-slate-700'],
                ] as const).map(([key, label, tone]) => (
                  <div key={key} className={`rounded-2xl p-4 ${tone}`}>
                    <p className="text-xs font-bold uppercase tracking-wider">{label}</p>
                    <p className="mt-1 text-2xl font-black tabular-nums">{data.supportHealth.statusCounts[key]}</p>
                  </div>
                ))}
              </div>

              <div className="mt-5 rounded-2xl bg-cream p-4">
                <p className="text-xs font-bold uppercase tracking-wider text-slate-500">Average resolution speed</p>
                <p className="mt-1 text-2xl font-black text-ink tabular-nums">
                  {data.supportHealth.avgResolutionHours === null
                    ? 'No resolved cases in period'
                    : `${data.supportHealth.avgResolutionHours.toFixed(1)} hours`}
                </p>
              </div>
            </section>
          </div>
        </>
      )}
    </div>
  );
}
