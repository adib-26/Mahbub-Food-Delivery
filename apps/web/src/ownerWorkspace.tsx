import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { api } from './api';
import { OwnerAnalyticsPanel } from './analytics';
import { type CustomerUser, days, type DeliveryAddress, formatMoney, formatDeliveryAddress, paymentMethodLabel, paymentStatusNote, disputeStatusNote, Brand, money, Modal } from './shared';
import { durationLabel, playAlertChime, showBrowserNotification, timeAgo, unlockAlertSound, usePolling } from './live';
import { imageErrorMessage, prepareImageUpload } from './images';


type BusinessDay = { open: string; close: string; closed?: boolean };

type RestaurantProfile = {
  id: string;
  name: string;
  description?: string | null;
  phone: string;
  address: string;
  city: string;
  logoUrl?: string | null;
  bannerUrl?: string | null;
  businessHours: Record<string, BusinessDay>;
  cuisineCategories: string[];
  deliveryRadiusKm: number;
  minimumOrderCents: number;
  status: 'OPEN' | 'BUSY' | 'CLOSED';
  listingStatus?: 'PENDING' | 'APPROVED' | 'REJECTED';
};


type RestaurantForm = Omit<RestaurantProfile, 'id' | 'description' | 'logoUrl' | 'bannerUrl'> & {
  description: string;
  logoUrl: string | null;
  bannerUrl: string | null;
};


type RestaurantSummary = Pick<RestaurantProfile, 'id' | 'name' | 'description' | 'city' | 'logoUrl' | 'bannerUrl' | 'status'> & {
  cuisineCategories?: string[];
  menuItemCount: number;
};


function emptyRestaurantForm(): RestaurantForm {
  return {
    name: '', description: '', phone: '', address: '', city: 'Kuala Lumpur', logoUrl: null, bannerUrl: null,
    cuisineCategories: ['Malaysian'], deliveryRadiusKm: 5, minimumOrderCents: 0, status: 'CLOSED',
    businessHours: Object.fromEntries(days.map((day) => [day, { open: '09:00', close: '22:00', closed: false }])),
  };
}


function profileToForm(profile: RestaurantProfile): RestaurantForm {
  return { ...profile, description: profile.description || '', logoUrl: profile.logoUrl || null, bannerUrl: profile.bannerUrl || null };
}


function ownerPath(path: string, restaurantId?: string | null) {
  if (!restaurantId) return path;
  return `${path}${path.includes('?') ? '&' : '?'}restaurantId=${encodeURIComponent(restaurantId)}`;
}


type OrderSelection = { type: 'variation' | 'add_on'; name: string; priceCents: number };

type RestaurantOrder = {
  id: string;
  status: string;
  paymentMethod?: 'CASH' | 'STRIPE';
  paymentStatus?: string | null;
  disputeStatus?: string | null;
  totalCents: number;
  subtotalCents: number;
  discountCents: number;
  couponCode: string | null;
  deliveryAddress: DeliveryAddress | null;
  createdAt: string;
  updatedAt: string;
  paidAt?: string | null;
  // When a pending order is cancelled automatically if nobody accepts it.
  acceptBy?: string | null;
  customerName: string;
  customerPhone: string | null;
  riderName?: string | null;
  pickedUpAt?: string | null;
  // The customer asked to cancel after the restaurant accepted. PENDING needs an answer.
  cancellationRequest?: {
    status: 'PENDING' | 'APPROVED' | 'DECLINED' | 'WITHDRAWN';
    reason: string | null;
    requestedAt: string | null;
    respondedAt: string | null;
    responseNote: string | null;
  } | null;
  items: Array<{ itemName: string; quantity: number; lineTotalCents: number; selections?: OrderSelection[] }>;
};

type OwnerOrderAction = 'ACCEPT' | 'REJECT' | 'PREPARE' | 'READY' | 'CANCEL' | 'APPROVE_CANCELLATION' | 'DECLINE_CANCELLATION';

function hasOpenCancellationRequest(order: RestaurantOrder) {
  return order.cancellationRequest?.status === 'PENDING' && ['CONFIRMED', 'PREPARING', 'READY'].includes(order.status);
}

const ownerOrderStatusStyles: Record<string, string> = {
  PENDING: 'bg-amber-100 text-amber-800',
  CONFIRMED: 'bg-sky-100 text-sky-800',
  PREPARING: 'bg-indigo-100 text-indigo-800',
  READY: 'bg-emerald-100 text-emerald-800',
  PICKED_UP: 'bg-slate-100 text-slate-700',
  DELIVERED: 'bg-slate-100 text-slate-700',
  CANCELLED: 'bg-red-100 text-red-800',
};

const ownerOrderStatusLabels: Record<string, string> = {
  PENDING: 'New',
  CONFIRMED: 'Accepted',
  PREPARING: 'Preparing',
  READY: 'Ready for pickup',
  PICKED_UP: 'With rider',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

const ownerOrderActions: Record<string, Array<{ action: OwnerOrderAction; label: string }>> = {
  PENDING: [
    { action: 'ACCEPT', label: 'Accept order' },
    { action: 'REJECT', label: 'Reject' },
  ],
  CONFIRMED: [
    { action: 'PREPARE', label: 'Start preparing' },
    { action: 'CANCEL', label: 'Cancel order' },
  ],
  PREPARING: [
    { action: 'READY', label: 'Mark ready for pickup' },
    { action: 'CANCEL', label: 'Cancel order' },
  ],
  READY: [{ action: 'CANCEL', label: 'Cancel order' }],
};

const activeKitchenStatuses = ['PENDING', 'CONFIRMED', 'PREPARING', 'READY'];

// Full sentences: the customer reads them in the cancellation notice.
const rejectionReasons = [
  'The kitchen is too busy to take this order right now.',
  'An item in this order is sold out.',
  'The restaurant is closing soon.',
  'We cannot deliver to this address.',
];

// Full sentences: the customer reads them when their cancellation request is declined.
const declineCancellationReasons = [
  'Your food is already being prepared.',
  'Your order is ready and waiting for a rider.',
];


function formatOrderDate(value: string) {
  return new Date(value).toLocaleString('en-MY', {
    day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}


const alertPreferenceKey = 'mahbub.kitchenAlerts';

function RestaurantOrders({ restaurantId, restaurantName }: { restaurantId: string; restaurantName: string }) {
  const [orders, setOrders] = useState<RestaurantOrder[] | null>(null);
  const [error, setError] = useState('');
  const [pollError, setPollError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState('');
  const [view, setView] = useState<'active' | 'history'>('active');
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [cancelling, setCancelling] = useState<{ order: RestaurantOrder; action: 'REJECT' | 'CANCEL' | 'APPROVE_CANCELLATION' | 'DECLINE_CANCELLATION' } | null>(null);
  const [alertsOn, setAlertsOn] = useState(() => localStorage.getItem(alertPreferenceKey) === 'on');
  const [now, setNow] = useState(() => Date.now());
  const knownPendingIds = useRef<Set<string> | null>(null);
  const knownRequestIds = useRef<Set<string> | null>(null);
  const requestSeq = useRef(0);

  async function loadOrders() {
    const request = ++requestSeq.current;
    const response = await api<{ orders: RestaurantOrder[] }>(ownerPath('/owner/orders', restaurantId));
    // An older poll that finishes late must not overwrite newer data.
    if (request !== requestSeq.current) return;
    const pending = response.orders.filter((order) => order.status === 'PENDING');
    if (knownPendingIds.current) {
      const fresh = pending.filter((order) => !knownPendingIds.current!.has(order.id));
      if (fresh.length) {
        playAlertChime();
        showBrowserNotification(
          fresh.length === 1 ? `New order for ${restaurantName}` : `${fresh.length} new orders for ${restaurantName}`,
          fresh.map((order) => `${formatMoney(order.totalCents)} · ${order.items.map((item) => `${item.quantity}× ${item.itemName}`).join(', ')}`).join('\n'),
          `mahbub-new-order-${restaurantId}`,
        );
      }
    }
    knownPendingIds.current = new Set(pending.map((order) => order.id));
    // A customer waiting to hear whether their order is cancelled gets the same alert as a new order.
    const requests = response.orders.filter(hasOpenCancellationRequest);
    if (knownRequestIds.current) {
      const freshRequests = requests.filter((order) => !knownRequestIds.current!.has(order.id));
      if (freshRequests.length) {
        playAlertChime();
        showBrowserNotification(
          freshRequests.length === 1 ? `A customer asked to cancel an order at ${restaurantName}` : `${freshRequests.length} customers asked to cancel orders at ${restaurantName}`,
          freshRequests.map((order) => `Order ${order.id.slice(0, 8).toUpperCase()}${order.cancellationRequest?.reason ? ` · ${order.cancellationRequest.reason}` : ''}`).join('\n'),
          `mahbub-cancellation-request-${restaurantId}`,
        );
      }
    }
    knownRequestIds.current = new Set(requests.map((order) => order.id));
    setOrders(response.orders);
    setLastUpdated(new Date());
    setPollError('');
  }

  useEffect(() => {
    loadOrders().catch((requestError) => setError(requestError instanceof Error ? requestError.message : 'Unable to load orders.'));
  }, []);

  // Kitchens often keep this tab in the background, so polling continues while it is hidden.
  usePolling(
    () => loadOrders().catch((requestError) => setPollError(requestError instanceof Error ? requestError.message : 'Connection lost.')),
    15_000,
    { pauseWhenHidden: false },
  );
  // Keeps the auto-cancel countdowns moving between polls.
  usePolling(() => setNow(Date.now()), 30_000);

  const pendingCount = orders?.filter((order) => order.status === 'PENDING').length || 0;
  const requestCount = orders?.filter(hasOpenCancellationRequest).length || 0;
  const attentionCount = pendingCount + requestCount;
  useEffect(() => {
    const baseTitle = document.title.replace(/^\(\d+\) /, '');
    document.title = attentionCount ? `(${attentionCount}) ${baseTitle}` : baseTitle;
    return () => {
      document.title = document.title.replace(/^\(\d+\) /, '');
    };
  }, [attentionCount]);

  async function enableAlerts() {
    unlockAlertSound();
    if ('Notification' in window && window.Notification.permission === 'default') {
      await window.Notification.requestPermission().catch(() => 'denied');
    }
    localStorage.setItem(alertPreferenceKey, 'on');
    setAlertsOn(true);
    playAlertChime();
  }

  // Sound needs a user gesture after each page load. Any click on the page re-arms it.
  useEffect(() => {
    if (!alertsOn) return;
    const arm = () => unlockAlertSound();
    window.addEventListener('pointerdown', arm, { once: true });
    return () => window.removeEventListener('pointerdown', arm);
  }, [alertsOn]);

  async function updateOrder(order: RestaurantOrder, action: OwnerOrderAction, note?: string) {
    setError('');
    setNotice('');
    setBusyId(`${order.id}:${action}`);
    try {
      await api(ownerPath(`/owner/orders/${order.id}`, restaurantId), {
        method: 'PATCH',
        body: JSON.stringify(note ? { action, note } : { action }),
      });
      setCancelling(null);
      const reference = order.id.slice(0, 8).toUpperCase();
      const cancels = action === 'REJECT' || action === 'CANCEL' || action === 'APPROVE_CANCELLATION';
      const refunded = cancels && order.paymentMethod === 'STRIPE' && order.paymentStatus === 'PAID';
      setNotice(
        action === 'APPROVE_CANCELLATION'
          ? `Order ${reference} was cancelled at the customer’s request.${refunded ? ' Their card payment is being refunded.' : ''}`
          : action === 'DECLINE_CANCELLATION'
            ? `The customer was told that order ${reference} is going ahead.`
            : cancels
              ? `Order ${reference} was cancelled and the customer was told why.${refunded ? ' Their card payment is being refunded.' : ''}`
              : `Order ${reference} is now ${(ownerOrderStatusLabels[{ ACCEPT: 'CONFIRMED', PREPARE: 'PREPARING', READY: 'READY' }[action as 'ACCEPT' | 'PREPARE' | 'READY']] || '').toLowerCase()}.`,
      );
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to update this order.');
    } finally {
      setBusyId('');
      await loadOrders().catch(() => undefined);
    }
  }

  function onAction(order: RestaurantOrder, action: OwnerOrderAction) {
    if (action === 'REJECT' || action === 'CANCEL' || action === 'APPROVE_CANCELLATION' || action === 'DECLINE_CANCELLATION') setCancelling({ order, action });
    else void updateOrder(order, action);
  }

  const activeCount = orders?.filter((order) => ['CONFIRMED', 'PREPARING'].includes(order.status)).length || 0;
  const readyCount = orders?.filter((order) => order.status === 'READY').length || 0;
  const visibleOrders = (orders || []).filter((order) => (view === 'active' ? activeKitchenStatuses.includes(order.status) : !activeKitchenStatuses.includes(order.status)));

  return (
    <div>
      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <OrderStat label="New" value={String(pendingCount)} note="Needs your decision" tone="amber" />
        <OrderStat label="In kitchen" value={String(activeCount)} note="Accepted or preparing" tone="blue" />
        <OrderStat label="Ready for pickup" value={String(readyCount)} note="Waiting for a rider" tone="green" />
      </div>
      <div className="mb-6 flex flex-col justify-between gap-4 rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200 sm:flex-row sm:items-center sm:p-6">
        <div>
          <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Kitchen queue</p>
          <h2 className="mt-1 text-xl font-black">Orders for this restaurant</h2>
          <p className="mt-1 text-sm text-slate-500" aria-live="polite">
            Refreshes every 15 seconds{lastUpdated ? ` · updated ${lastUpdated.toLocaleTimeString('en-MY', { hour: 'numeric', minute: '2-digit', second: '2-digit' })}` : ''}.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {!alertsOn ? (
            <button type="button" className="rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-amber-600" onClick={() => void enableAlerts()}>
              Turn on new-order alerts
            </button>
          ) : (
            <button type="button" className="rounded-xl border border-sage px-4 py-2.5 text-sm font-bold text-slate-600 transition hover:bg-sage" onClick={() => { localStorage.removeItem(alertPreferenceKey); setAlertsOn(false); }}>
              Alerts on · turn off
            </button>
          )}
          <button
            type="button"
            className="rounded-xl border border-sage px-4 py-2.5 text-sm font-bold text-brand transition hover:bg-sage disabled:opacity-60"
            disabled={Boolean(busyId)}
            onClick={() => {
              setError('');
              void loadOrders().catch((requestError) => setError(requestError instanceof Error ? requestError.message : 'Unable to refresh orders.'));
            }}
          >
            Refresh orders
          </button>
        </div>
      </div>
      {pollError && <p className="mb-5 rounded-2xl bg-amber-50 p-4 text-sm font-medium text-amber-900" role="alert">Could not refresh the queue ({pollError}). Showing the last orders received; retrying automatically.</p>}
      {error && <p className="mb-5 rounded-2xl bg-red-50 p-4 text-sm font-medium text-red-700" role="alert">{error}</p>}
      {notice && <p className="mb-5 rounded-2xl bg-emerald-50 p-4 text-sm font-medium text-emerald-800" role="status">{notice}</p>}
      {requestCount > 0 && (
        <p className="mb-5 rounded-2xl bg-red-50 p-4 text-sm font-bold text-red-800" role="alert">
          {requestCount === 1 ? 'A customer asked to cancel an order.' : `${requestCount} customers asked to cancel orders.`} Approve or decline it below; the customer is waiting for your answer.
        </p>
      )}
      <div className="mb-4 flex gap-2" role="group" aria-label="Order list">
        {(['active', 'history'] as const).map((option) => (
          <button key={option} type="button" aria-pressed={view === option} className={`rounded-full px-4 py-2 text-sm font-bold transition ${view === option ? 'bg-ink text-white' : 'bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50'}`} onClick={() => setView(option)}>
            {option === 'active' ? `Active (${pendingCount + activeCount + readyCount})` : 'Recent history'}
          </button>
        ))}
      </div>
      {!orders ? (
        error ? <button type="button" className="rounded-xl border border-brand px-4 py-2 text-sm font-bold text-brand" onClick={() => { setError(''); void loadOrders().catch((requestError) => setError(requestError instanceof Error ? requestError.message : 'Unable to load orders.')); }}>Try again</button> : <p className="text-slate-500">Loading orders…</p>
      ) : visibleOrders.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-slate-300 bg-white px-5 py-10 text-center text-slate-500">{view === 'active' ? 'No orders need attention right now. New customer orders appear here.' : 'No finished orders yet.'}</p>
      ) : (
        <div className="grid gap-4">
          {visibleOrders.map((order) => <RestaurantOrderCard key={order.id} order={order} busyId={busyId} now={now} onAction={onAction} />)}
        </div>
      )}
      {cancelling && (cancelling.action === 'REJECT' || cancelling.action === 'CANCEL' ? (
        <CancelOrderDialog
          order={cancelling.order}
          action={cancelling.action}
          busy={busyId === `${cancelling.order.id}:${cancelling.action}`}
          onClose={() => setCancelling(null)}
          onConfirm={(reason) => void updateOrder(cancelling.order, cancelling.action, reason)}
        />
      ) : (
        <CancellationRequestDialog
          order={cancelling.order}
          action={cancelling.action}
          busy={busyId === `${cancelling.order.id}:${cancelling.action}`}
          onClose={() => setCancelling(null)}
          onConfirm={(note) => void updateOrder(cancelling.order, cancelling.action, note)}
        />
      ))}
    </div>
  );
}

function CancellationRequestDialog({ order, action, busy, onClose, onConfirm }: { order: RestaurantOrder; action: 'APPROVE_CANCELLATION' | 'DECLINE_CANCELLATION'; busy: boolean; onClose: () => void; onConfirm: (note?: string) => void }) {
  const [choice, setChoice] = useState(declineCancellationReasons[0]);
  const [otherReason, setOtherReason] = useState('');
  const declining = action === 'DECLINE_CANCELLATION';
  const reason = choice === 'other' ? otherReason.trim() : choice;
  const refunds = order.paymentMethod === 'STRIPE' && (order.paymentStatus === 'PAID' || order.paymentStatus === 'PARTIALLY_REFUNDED');
  const customerReason = order.cancellationRequest?.reason;
  return (
    <Modal title={declining ? 'Keep this order?' : 'Cancel at the customer’s request?'} eyebrow={`Order ${order.id.slice(0, 8).toUpperCase()}`} onClose={onClose}>
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (!declining) onConfirm(); else if (reason.length >= 3) onConfirm(reason); }}>
        {customerReason && <p className="rounded-xl bg-cream p-3 text-sm text-slate-700"><span className="font-bold text-ink">The customer said:</span> {customerReason}</p>}
        {declining ? (
          <>
            <p className="text-sm text-slate-600">The order goes ahead and the customer is told why it could not be cancelled.</p>
            <fieldset className="space-y-2">
              <legend className="text-sm font-bold text-slate-700">Reason</legend>
              {[...declineCancellationReasons, 'other'].map((option) => (
                <label key={option} className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 text-sm ${choice === option ? 'border-brand bg-cream' : 'border-slate-200'}`}>
                  <input type="radio" name="decline-cancellation-reason" className="mt-0.5" checked={choice === option} onChange={() => setChoice(option)} />
                  <span>{option === 'other' ? 'Another reason' : option}</span>
                </label>
              ))}
            </fieldset>
            {choice === 'other' && (
              <label className="block text-sm font-bold text-slate-700">Tell the customer why
                <textarea className="field mt-1 min-h-20 !mb-0" required minLength={3} maxLength={300} value={otherReason} onChange={(event) => setOtherReason(event.target.value)} />
              </label>
            )}
          </>
        ) : (
          <p className="text-sm text-slate-600">The order is cancelled and the customer is told you agreed.{refunds ? ' Their card payment is refunded in full automatically.' : ''} This cannot be undone.</p>
        )}
        <div className="flex flex-col-reverse gap-3 border-t border-slate-100 pt-5 sm:flex-row sm:justify-end">
          <button type="button" className="rounded-xl px-5 py-3 text-sm font-bold text-slate-600 hover:bg-slate-100" onClick={onClose} disabled={busy}>Back</button>
          {declining ? (
            <button type="submit" className="rounded-xl bg-brand px-5 py-3 text-sm font-bold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-60" disabled={busy || reason.length < 3}>{busy ? 'Saving…' : 'Keep order'}</button>
          ) : (
            <button type="submit" className="rounded-xl bg-red-600 px-5 py-3 text-sm font-bold text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-60" disabled={busy}>{busy ? 'Cancelling…' : 'Cancel order'}</button>
          )}
        </div>
      </form>
    </Modal>
  );
}

function CancelOrderDialog({ order, action, busy, onClose, onConfirm }: { order: RestaurantOrder; action: 'REJECT' | 'CANCEL'; busy: boolean; onClose: () => void; onConfirm: (reason: string) => void }) {
  const [choice, setChoice] = useState(rejectionReasons[0]);
  const [otherReason, setOtherReason] = useState('');
  const reason = choice === 'other' ? otherReason.trim() : choice;
  const refunds = order.paymentMethod === 'STRIPE' && (order.paymentStatus === 'PAID' || order.paymentStatus === 'PARTIALLY_REFUNDED');
  return (
    <Modal title={action === 'REJECT' ? 'Reject this order?' : 'Cancel this order?'} eyebrow={`Order ${order.id.slice(0, 8).toUpperCase()}`} onClose={onClose}>
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (reason.length >= 3) onConfirm(reason); }}>
        <p className="text-sm text-slate-600">
          The customer is notified with the reason you choose.{refunds ? ' Their card payment is refunded in full automatically.' : ''} This cannot be undone.
        </p>
        <fieldset className="space-y-2">
          <legend className="text-sm font-bold text-slate-700">Reason</legend>
          {[...rejectionReasons, 'other'].map((option) => (
            <label key={option} className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 text-sm ${choice === option ? 'border-brand bg-cream' : 'border-slate-200'}`}>
              <input type="radio" name="cancel-reason" className="mt-0.5" checked={choice === option} onChange={() => setChoice(option)} />
              <span>{option === 'other' ? 'Another reason' : option}</span>
            </label>
          ))}
        </fieldset>
        {choice === 'other' && (
          <label className="block text-sm font-bold text-slate-700">Tell the customer why
            <textarea className="field mt-1 min-h-20 !mb-0" required minLength={3} maxLength={300} value={otherReason} onChange={(event) => setOtherReason(event.target.value)} />
          </label>
        )}
        <div className="flex flex-col-reverse gap-3 border-t border-slate-100 pt-5 sm:flex-row sm:justify-end">
          <button type="button" className="rounded-xl px-5 py-3 text-sm font-bold text-slate-600 hover:bg-slate-100" onClick={onClose} disabled={busy}>Keep order</button>
          <button type="submit" className="rounded-xl bg-red-600 px-5 py-3 text-sm font-bold text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-60" disabled={busy || reason.length < 3}>{busy ? 'Cancelling…' : action === 'REJECT' ? 'Reject order' : 'Cancel order'}</button>
        </div>
      </form>
    </Modal>
  );
}


function OrderStat({ label, value, note, tone }: { label: string; value: string; note: string; tone: 'amber' | 'blue' | 'green' }) {
  const styles = {
    amber: 'bg-amber-50 text-amber-800',
    blue: 'bg-sky-50 text-sky-800',
    green: 'bg-emerald-50 text-emerald-800',
  };
  return <div className={`rounded-2xl p-5 ${styles[tone]}`}><p className="text-xs font-bold uppercase tracking-[.16em]">{label}</p><p className="mt-2 text-3xl font-black">{value}</p><p className="mt-1 text-sm opacity-80">{note}</p></div>;
}


function RestaurantOrderCard({
  order,
  busyId,
  now,
  onAction,
}: {
  order: RestaurantOrder;
  busyId: string;
  now: number;
  onAction: (order: RestaurantOrder, action: OwnerOrderAction) => void;
}) {
  const paymentDetail = [paymentStatusNote(order.paymentStatus), disputeStatusNote(order.disputeStatus)].filter(Boolean).join(' · ');
  const refundedCard = order.paymentMethod === 'STRIPE' && (order.paymentStatus === 'REFUNDED' || order.paymentStatus === 'REFUND_PENDING') && order.status !== 'CANCELLED';
  const acceptByMs = order.acceptBy ? new Date(order.acceptBy).getTime() - now : null;
  const placedAt = order.paidAt || order.createdAt;
  const isNew = order.status === 'PENDING';
  const openRequest = hasOpenCancellationRequest(order);
  const request = order.cancellationRequest;
  // With an open request, the banner's "Agree and cancel" replaces the kitchen's own Cancel.
  const actions = (ownerOrderActions[order.status] || []).filter(({ action }) => !(openRequest && action === 'CANCEL'));
  return (
    <article className={`rounded-3xl bg-white p-5 shadow-sm ring-1 sm:p-6 ${openRequest ? 'ring-2 ring-red-400' : isNew ? 'ring-2 ring-amber-400' : 'ring-slate-200'}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Order {order.id.slice(0, 8).toUpperCase()}</p>
          <p className="mt-1 text-sm text-slate-500">{formatOrderDate(placedAt)} · {timeAgo(placedAt, now)}</p>
        </div>
        <div className="flex items-center gap-3">
          <span className={`rounded-full px-3 py-1 text-xs font-bold uppercase tracking-wider ${ownerOrderStatusStyles[order.status] || 'bg-slate-100 text-slate-700'}`}>{ownerOrderStatusLabels[order.status] || order.status.replace(/_/g, ' ')}</span>
          <span className="text-lg font-black text-brand">{formatMoney(order.totalCents)}</span>
        </div>
      </div>
      {isNew && acceptByMs !== null && (
        <p className={`mt-3 rounded-xl px-3 py-2 text-sm font-bold ${acceptByMs < 15 * 60_000 ? 'bg-red-50 text-red-700' : 'bg-amber-50 text-amber-900'}`}>
          {acceptByMs > 0 ? `Accept within ${durationLabel(acceptByMs)}, or it is cancelled automatically.` : 'This order is being cancelled because it was not accepted in time.'}
        </p>
      )}
      {refundedCard && <p className="mt-3 rounded-xl bg-red-50 px-3 py-2 text-sm font-bold text-red-700">The card payment for this order was refunded. Do not prepare it; reject or cancel it instead.</p>}
      {openRequest && (
        <div className="mt-3 rounded-2xl bg-red-50 p-4 text-sm text-red-900" role="alert">
          <p className="font-black">The customer asked to cancel this order{request?.requestedAt ? ` ${timeAgo(request.requestedAt, now)}` : ''}.</p>
          {request?.reason && <p className="mt-1">“{request.reason}”</p>}
          <p className="mt-1 text-red-800">Answer before you continue. If you cancel, {order.paymentMethod === 'STRIPE' ? 'the card payment is refunded in full.' : 'the customer pays nothing.'}</p>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <button type="button" className="rounded-xl bg-red-600 px-4 py-2.5 font-bold text-white transition hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50" disabled={Boolean(busyId)} onClick={() => onAction(order, 'APPROVE_CANCELLATION')}>
              {busyId === `${order.id}:APPROVE_CANCELLATION` ? 'Updating…' : 'Agree and cancel'}
            </button>
            <button type="button" className="rounded-xl border border-red-200 bg-white px-4 py-2.5 font-bold text-red-800 transition hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-50" disabled={Boolean(busyId)} onClick={() => onAction(order, 'DECLINE_CANCELLATION')}>
              {busyId === `${order.id}:DECLINE_CANCELLATION` ? 'Updating…' : 'Keep order'}
            </button>
          </div>
        </div>
      )}
      {request && request.status === 'DECLINED' && order.status !== 'CANCELLED' && (
        <p className="mt-3 rounded-xl bg-slate-50 px-3 py-2 text-sm text-slate-600"><span className="font-bold text-ink">Cancellation request declined.</span> {request.responseNote}</p>
      )}
      {request && request.status === 'APPROVED' && order.status === 'CANCELLED' && (
        <p className="mt-3 rounded-xl bg-slate-50 px-3 py-2 text-sm text-slate-600">Cancelled at the customer’s request{request.reason ? `: “${request.reason}”` : '.'}</p>
      )}
      <p className="mt-2 text-sm font-semibold text-slate-600">Payment: {paymentMethodLabel(order.paymentMethod)}{order.paymentMethod === 'CASH' ? ` · rider collects ${formatMoney(order.totalCents)}` : ''}{paymentDetail ? ` · ${paymentDetail}` : ''}</p>
      <ul className="mt-4 space-y-2 rounded-2xl bg-cream/60 p-4 text-sm text-slate-700">
        {order.items.map((item, index) => (
          <li key={`${order.id}-${item.itemName}-${index}`} className="flex justify-between gap-4">
            <span>
              <span className="text-base font-black text-ink">{item.quantity} × {item.itemName}</span>
              {item.selections && item.selections.length > 0 && (
                <span className="mt-0.5 block text-sm text-slate-600">
                  {item.selections.map((selection) => `${selection.type === 'add_on' ? '+ ' : ''}${selection.name}`).join(' · ')}
                </span>
              )}
            </span>
            <span className="shrink-0 font-semibold text-ink">{formatMoney(item.lineTotalCents)}</span>
          </li>
        ))}
        {order.discountCents > 0 && <li className="flex justify-between gap-4 border-t border-sage pt-2 text-slate-500"><span>Discount{order.couponCode ? ` (${order.couponCode})` : ''}</span><span>−{formatMoney(order.discountCents)}</span></li>}
      </ul>
      <div className="mt-4 grid gap-3 text-sm text-slate-600 sm:grid-cols-2">
        <p><span className="font-bold text-ink">Customer.</span> {order.customerName}{order.customerPhone ? <> · <a className="font-semibold text-brand underline" href={`tel:${order.customerPhone.replace(/[^\d+]/g, '')}`}>{order.customerPhone}</a></> : ''}</p>
        <p><span className="font-bold text-ink">Deliver to.</span> {order.deliveryAddress?.recipientName ? `${order.deliveryAddress.recipientName} · ` : ''}{formatDeliveryAddress(order.deliveryAddress)}</p>
        {order.riderName && <p className="sm:col-span-2"><span className="font-bold text-ink">Rider.</span> {order.riderName}{order.pickedUpAt ? ` · picked up ${formatOrderDate(order.pickedUpAt)}` : ''}</p>}
      </div>
      {actions.length > 0 && <div className="mt-5 flex flex-col gap-3 sm:flex-row">
        {actions.map(({ action, label }) => {
          const actionBusy = busyId === `${order.id}:${action}`;
          const destructive = action === 'REJECT' || action === 'CANCEL';
          // The kitchen answers an open cancellation request before cooking moves on.
          const waitsForAnswer = openRequest && !destructive;
          return <button
            key={action}
            type="button"
            className={`rounded-xl px-4 py-3 font-bold transition disabled:cursor-not-allowed disabled:opacity-50 ${destructive ? 'border border-red-200 text-red-700 hover:bg-red-50 sm:ml-auto' : 'bg-brand text-white hover:bg-emerald-800'}`}
            disabled={Boolean(busyId) || (refundedCard && !destructive) || waitsForAnswer}
            title={waitsForAnswer ? 'Answer the customer’s cancellation request first.' : undefined}
            onClick={() => onAction(order, action)}
          >
            {actionBusy ? 'Updating…' : label}
          </button>;
        })}
      </div>}
    </article>
  );
}


export function RestaurantDashboard({ user, onSignOut }: { user: CustomerUser; onSignOut: () => void }) {
  const [restaurant, setRestaurant] = useState<RestaurantProfile | null>(null);
  const [restaurants, setRestaurants] = useState<RestaurantSummary[]>([]);
  const [availableRestaurants, setAvailableRestaurants] = useState<RestaurantSummary[]>([]);
  const [selectedRestaurantId, setSelectedRestaurantId] = useState<string | null>(() => localStorage.getItem('ownerRestaurantId'));
  const [form, setForm] = useState<RestaurantForm>(emptyRestaurantForm);
  const [loading, setLoading] = useState(true);
  const [switching, setSwitching] = useState(false);
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [statusSaving, setStatusSaving] = useState(false);
  // A kitchen display that reloads should come back to the order queue, not the profile form.
  const [workspace, setWorkspaceState] = useState<'profile' | 'menu' | 'orders' | 'analytics'>(() => {
    const saved = localStorage.getItem('ownerWorkspaceTab');
    return saved === 'menu' || saved === 'orders' || saved === 'analytics' || saved === 'profile' ? saved : 'orders';
  });
  const setWorkspace = (view: 'profile' | 'menu' | 'orders' | 'analytics') => {
    localStorage.setItem('ownerWorkspaceTab', view);
    setWorkspaceState(view);
  };
  const ownerTabRefs = useRef<Record<'profile' | 'menu' | 'orders' | 'analytics', HTMLButtonElement | null>>({
    profile: null,
    menu: null,
    orders: null,
    analytics: null,
  });

  async function loadRestaurants(preferredId?: string | null) {
    const listing = await api<{ restaurants: RestaurantSummary[]; availableRestaurants: RestaurantSummary[] }>('/owner/restaurants');
    setRestaurants(listing.restaurants);
    setAvailableRestaurants(listing.availableRestaurants);
    const storedId = preferredId || localStorage.getItem('ownerRestaurantId');
    const nextId = storedId && listing.restaurants.some((item) => item.id === storedId)
      ? storedId
      : listing.restaurants[0]?.id || null;
    setSelectedRestaurantId(nextId);
    if (!nextId) {
      localStorage.removeItem('ownerRestaurantId');
      setRestaurant(null);
      setForm(emptyRestaurantForm());
      setCreating(true);
      setWorkspace('profile');
      return;
    }
    localStorage.setItem('ownerRestaurantId', nextId);
    const response = await api<{ restaurant: RestaurantProfile }>(ownerPath('/owner/restaurant', nextId));
    setRestaurant(response.restaurant);
    setForm(profileToForm(response.restaurant));
    setCreating(false);
  }

  useEffect(() => {
    let active = true;
    loadRestaurants()
      .catch(() => active && setError('We could not load your restaurant workspace.'))
      .finally(() => active && setLoading(false));
    return () => { active = false; };
  }, []);

  async function selectRestaurant(id: string) {
    setSwitching(true); setError(''); setNotice('');
    try {
      localStorage.setItem('ownerRestaurantId', id);
      setSelectedRestaurantId(id);
      const response = await api<{ restaurant: RestaurantProfile }>(ownerPath('/owner/restaurant', id));
      setRestaurant(response.restaurant);
      setForm(profileToForm(response.restaurant));
      setCreating(false);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to switch restaurants.');
    } finally { setSwitching(false); }
  }

  function startCreating() {
    localStorage.removeItem('ownerRestaurantId');
    setSelectedRestaurantId(null);
    setRestaurant(null);
    setForm(emptyRestaurantForm());
    setCreating(true);
    setWorkspace('profile');
    setNotice(''); setError('');
  }

  async function claimRestaurant(item: RestaurantSummary) {
    if (!window.confirm(`Claim ${item.name}? It stays hidden from customers and closed until an administrator approves the claim.`)) return;
    setSwitching(true); setError('');
    try {
      const response = await api<{ restaurant: RestaurantProfile }>(`/owner/restaurant/${item.id}/claim`, { method: 'POST' });
      await loadRestaurants(response.restaurant.id);
      setNotice(response.restaurant.listingStatus === 'PENDING'
        ? `${response.restaurant.name} is hidden from customers until an administrator approves the claim.`
        : `You are now managing ${response.restaurant.name}.`);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to claim this restaurant.');
    } finally { setSwitching(false); }
  }

  // Open, busy, and closed take effect at once for an existing restaurant, without saving
  // (or re-validating) the rest of the profile form.
  async function changeStatus(status: RestaurantForm['status']) {
    if (!restaurant) {
      setForm((current) => ({ ...current, status }));
      return;
    }
    if (status === restaurant.status) return;
    setStatusSaving(true); setError(''); setNotice('');
    try {
      const response = await api<{ restaurant: RestaurantProfile }>(ownerPath('/owner/restaurant/status', restaurant.id), {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
      setRestaurant(response.restaurant);
      setForm((current) => ({ ...current, status: response.restaurant.status }));
      setRestaurants((current) => current.map((item) => (item.id === response.restaurant.id ? { ...item, status: response.restaurant.status } : item)));
      setNotice(status === 'OPEN' ? 'You are open for orders.' : status === 'BUSY' ? 'Customers now see longer wait times.' : 'New orders are paused until you reopen.');
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to change the restaurant status.');
    } finally { setStatusSaving(false); }
  }

  function updateHour(day: string, key: keyof BusinessDay, value: string | boolean) {
    setForm((current) => ({
      ...current,
      businessHours: { ...current.businessHours, [day]: { ...current.businessHours[day], [key]: value } },
    }));
  }

  async function readImage(event: ChangeEvent<HTMLInputElement>, field: 'logoUrl' | 'bannerUrl') {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setError('');
    try {
      // Phone photos are scaled down in the browser so they fit the upload limit.
      const dataUrl = await prepareImageUpload(file, { maxDimension: field === 'bannerUrl' ? 1600 : 800 });
      setForm((current) => ({ ...current, [field]: dataUrl }));
    } catch (imageError) {
      setError(imageErrorMessage(imageError));
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true); setError(''); setNotice('');
    const payload = { ...form, cuisineCategories: form.cuisineCategories.map((item) => item.trim()).filter(Boolean) };
    try {
      const response = await api<{ restaurant: RestaurantProfile }>(ownerPath('/owner/restaurant', restaurant?.id), {
        method: restaurant ? 'PUT' : 'POST', body: JSON.stringify(payload),
      });
      setRestaurant(response.restaurant);
      setForm(profileToForm(response.restaurant));
      if (!restaurant) await loadRestaurants(response.restaurant.id);
      setNotice(!restaurant || response.restaurant.listingStatus === 'PENDING'
        ? `${response.restaurant.name} is saved. Customers can see it after an administrator approves the listing.`
        : 'Restaurant settings saved.');
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to save the restaurant.');
    } finally { setSaving(false); }
  }

  if (loading) return <div className="grid min-h-screen place-items-center bg-cream text-ink">Loading restaurant workspace…</div>;

  const statusTone = { OPEN: 'bg-emerald-100 text-emerald-800', BUSY: 'bg-amber-100 text-amber-800', CLOSED: 'bg-slate-200 text-slate-700' };
  return (
    <div className="min-h-screen bg-[#f6f7f4] text-ink">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-5 py-4 sm:px-8">
          <Brand />
          <div className="flex items-center gap-4">
            <span className="hidden text-sm text-slate-500 sm:block">{user.fullName}</span>
            <button type="button" className="rounded-full border border-sage px-4 py-2 text-sm font-semibold transition hover:bg-sage" onClick={onSignOut}>Sign out</button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-7xl px-5 py-8 sm:px-8 sm:py-10">
        <section className="mb-8 rounded-3xl bg-ink p-5 text-white shadow-sm sm:p-6">
          <div className="flex flex-col justify-between gap-5 lg:flex-row lg:items-center">
            <div>
              <p className="text-xs font-bold uppercase tracking-[.18em] text-emerald-200">Restaurant access</p>
              <h2 className="mt-2 text-2xl font-black">Choose where you want to work</h2>
              <p className="mt-1 max-w-2xl text-sm text-slate-300">Switch between restaurants you manage, claim an unassigned restaurant, or create a new storefront.</p>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row">
              {restaurants.length > 0 && <select
                className="min-w-56 rounded-xl border border-white/15 bg-white px-4 py-3 text-sm font-bold text-ink outline-none"
                value={creating ? '' : selectedRestaurantId || ''}
                disabled={switching}
                aria-label="Select restaurant"
                onChange={(event) => event.target.value ? void selectRestaurant(event.target.value) : startCreating()}
              >
                <option value="">Create a new restaurant</option>
                {restaurants.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.city}</option>)}
              </select>}
              <button type="button" className="rounded-xl bg-emerald-400 px-4 py-3 text-sm font-black text-ink transition hover:bg-emerald-300 disabled:opacity-60" disabled={switching} onClick={startCreating}>+ New restaurant</button>
            </div>
          </div>
          {availableRestaurants.length > 0 && <div className="mt-5 border-t border-white/10 pt-5">
            <p className="text-sm font-bold text-emerald-100">Existing restaurants available to claim</p>
            <div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {availableRestaurants.map((item) => <div key={item.id} className="flex items-center gap-3 rounded-2xl bg-white/10 p-3">
                <div className="grid h-12 w-12 shrink-0 place-items-center overflow-hidden rounded-xl bg-white/10 text-lg font-black text-emerald-200">{item.logoUrl ? <img src={item.logoUrl} alt="" className="h-full w-full object-cover" /> : item.name.slice(0, 1).toUpperCase()}</div>
                <div className="min-w-0 flex-1"><p className="truncate font-bold">{item.name}</p><p className="text-xs text-slate-300">{item.city} · {item.menuItemCount} menu item{item.menuItemCount === 1 ? '' : 's'}</p></div>
                <button type="button" className="shrink-0 rounded-lg bg-white px-3 py-2 text-xs font-black text-ink hover:bg-emerald-100 disabled:opacity-60" disabled={switching} onClick={() => void claimRestaurant(item)}>Claim</button>
              </div>)}
            </div>
          </div>}
        </section>
        <div className="mb-8 flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
          <div>
            <p className="text-sm font-bold uppercase tracking-[.18em] text-brand">Restaurant workspace</p>
            <h1 className="mt-2 text-3xl font-black tracking-tight sm:text-4xl">{workspace === 'analytics' ? 'Restaurant analytics' : workspace === 'orders' ? 'Order queue' : workspace === 'menu' ? 'Menu management' : restaurant ? 'Restaurant settings' : 'Set up your restaurant'}</h1>
            <p className="mt-2 max-w-xl text-slate-500">{workspace === 'analytics' ? 'Track revenue, order conversion, top-selling dishes, kitchen prep speed, and promotion performance.' : workspace === 'orders' ? 'Review new orders, move accepted meals through the kitchen, and prepare them for pickup.' : workspace === 'menu' ? 'Build a customer-ready menu with real prices, choices, availability, and scheduled promotions.' : 'Keep your storefront accurate so customers know exactly when and how to order.'}</p>
          </div>
          {restaurant && <span className={`w-fit rounded-full px-3 py-1.5 text-sm font-bold ${statusTone[restaurant.status]}`}>{restaurant.status === 'OPEN' ? '● Open for orders' : restaurant.status === 'BUSY' ? '● Busy right now' : '● Closed'}</span>}
        </div>
        {restaurant?.listingStatus === 'PENDING' && (
          <p className="mb-6 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900" role="status"><span className="font-black">Waiting for approval.</span> Customers cannot see {restaurant.name} until an administrator approves the listing. You can finish the profile and menu in the meantime.</p>
        )}
        {restaurant?.listingStatus === 'REJECTED' && (
          <p className="mb-6 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-800" role="status"><span className="font-black">Listing not approved.</span> {restaurant.name} is hidden from customers. Contact Mahbub support to find out what to change.</p>
        )}

        <div
          role="tablist"
          aria-label="Restaurant workspace"
          className="workspace-tablist mb-6 w-full gap-1 rounded-2xl bg-white p-1.5 shadow-sm ring-1 ring-slate-200 sm:w-fit"
        >
          {(['profile', 'menu', 'orders', 'analytics'] as const).map((view, idx, all) => {
            const selected = workspace === view;
            const label = view === 'profile' ? 'Restaurant profile' : view === 'menu' ? 'Menu & pricing' : view === 'orders' ? 'Orders' : 'Analytics';
            return (
              <button
                key={view}
                ref={(node) => { ownerTabRefs.current[view] = node; }}
                id={`owner-tab-${view}`}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onKeyDown={(event) => {
                  let nextIdx = idx;
                  if (event.key === 'ArrowRight') nextIdx = (idx + 1) % all.length;
                  else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + all.length) % all.length;
                  else if (event.key === 'Home') nextIdx = 0;
                  else if (event.key === 'End') nextIdx = all.length - 1;
                  else return;
                  event.preventDefault();
                  const nextKey = all[nextIdx];
                  ownerTabRefs.current[nextKey]?.focus();
                  ownerTabRefs.current[nextKey]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                }}
                onClick={() => setWorkspace(view)}
                className={`workspace-tab rounded-xl px-4 py-2.5 text-sm font-bold transition ${selected ? 'bg-brand text-white shadow-sm' : 'text-slate-600 hover:text-ink'}`}
              >
                {label}
              </button>
            );
          })}
        </div>

        {workspace === 'analytics' ? (
          <div role="tabpanel" aria-labelledby="owner-tab-analytics">
            {restaurant ? (
              <OwnerAnalyticsPanel restaurantId={restaurant.id} />
            ) : (
              <div className="rounded-3xl border border-dashed border-slate-300 bg-white px-6 py-16 text-center shadow-sm">
                <p className="text-lg font-black">Manage a restaurant to view analytics</p>
                <p className="mt-2 text-slate-500">Claim an existing restaurant or complete your restaurant profile first.</p>
              </div>
            )}
          </div>
        ) : workspace === 'orders' ? restaurant ? <RestaurantOrders key={restaurant.id} restaurantId={restaurant.id} restaurantName={restaurant.name} /> : <div className="rounded-3xl border border-dashed border-slate-300 bg-white px-6 py-16 text-center shadow-sm"><p className="text-lg font-black">Manage a restaurant to view orders</p><p className="mt-2 text-slate-500">Claim an existing restaurant or complete your restaurant profile first.</p></div> : workspace === 'profile' ? <form onSubmit={save} className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="space-y-6">
            <section className="overflow-hidden rounded-3xl bg-white shadow-sm ring-1 ring-slate-200">
              <div className="relative h-44 bg-gradient-to-br from-brand via-emerald-700 to-teal-600">
                {form.bannerUrl && <img src={form.bannerUrl} alt="Restaurant banner preview" className="h-full w-full object-cover" />}
                <label className="absolute right-4 top-4 cursor-pointer rounded-xl bg-white/95 px-3 py-2 text-sm font-bold text-ink shadow-sm hover:bg-white">
                  {form.bannerUrl ? 'Change banner' : 'Upload banner'}
                  <input className="sr-only" type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => readImage(event, 'bannerUrl')} />
                </label>
                {form.bannerUrl && <button type="button" className="absolute right-4 top-14 rounded-xl bg-ink/80 px-3 py-2 text-xs font-bold text-white hover:bg-ink" onClick={() => setForm({ ...form, bannerUrl: null })}>Remove banner</button>}
              </div>
              <div className="relative px-5 pb-6 pt-14 sm:px-7">
                <div className="absolute -top-12 left-5 grid h-24 w-24 place-items-center overflow-hidden rounded-2xl border-4 border-white bg-sage text-3xl font-black text-brand shadow-sm sm:left-7">
                  {form.logoUrl ? <img src={form.logoUrl} alt="Restaurant logo preview" className="h-full w-full object-cover" /> : form.name.slice(0, 1).toUpperCase() || 'M'}
                </div>
                <label className="absolute right-5 top-4 cursor-pointer text-sm font-bold text-brand hover:underline sm:right-7">
                  Upload logo
                  <input className="sr-only" type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => readImage(event, 'logoUrl')} />
                </label>
                {form.logoUrl && <button type="button" className="absolute left-32 top-4 text-sm font-bold text-slate-500 hover:text-ink sm:left-36" onClick={() => setForm({ ...form, logoUrl: null })}>Remove logo</button>}
                <SectionTitle eyebrow="Public profile" title="Tell customers about your restaurant" />
                <div className="mt-5 grid gap-4 sm:grid-cols-2">
                  <Input label="Restaurant name" value={form.name} required onChange={(value) => setForm({ ...form, name: value })} />
                  <Input label="Phone number" value={form.phone} required placeholder="+60 12 345 6789" onChange={(value) => setForm({ ...form, phone: value })} />
                  <div className="sm:col-span-2"><Input label="Street address" value={form.address} required placeholder="123 Jalan Tun Razak" onChange={(value) => setForm({ ...form, address: value })} /></div>
                  <Input label="City" value={form.city} required onChange={(value) => setForm({ ...form, city: value })} />
                  <label className="block text-sm font-bold text-slate-700">Cuisine categories
                    <input className="field mt-1 !mb-0" value={form.cuisineCategories.join(', ')} onChange={(event) => setForm({ ...form, cuisineCategories: event.target.value.split(',') })} placeholder="Malaysian, Halal, Rice bowls" />
                    <span className="mt-1 block text-xs font-normal text-slate-400">Separate categories with commas.</span>
                  </label>
                  <label className="block text-sm font-bold text-slate-700 sm:col-span-2">Restaurant description
                    <textarea className="field mt-1 min-h-24 !mb-0 resize-y" maxLength={1000} value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} placeholder="What makes your food special?" />
                  </label>
                </div>
              </div>
            </section>

            <section className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200 sm:p-7">
              <SectionTitle eyebrow="Availability" title="Business hours" note="Set the schedule your customers see before placing an order." />
              <div className="mt-5 divide-y divide-slate-100">
                {days.map((day) => {
                  const schedule = form.businessHours[day];
                  return <div key={day} className="grid grid-cols-[3rem_1fr_1fr] items-center gap-x-3 gap-y-2 py-3 sm:grid-cols-[130px_1fr_1fr_auto]">
                    <span className="font-bold text-slate-700" id={`hours-${day}`}>{day.slice(0, 3)}</span>
                    <input className="field !mb-0 !px-2 sm:!px-3" type="time" aria-label={`${day} opening time`} disabled={schedule.closed} value={schedule.open} onChange={(event) => updateHour(day, 'open', event.target.value)} />
                    <input className="field !mb-0 !px-2 sm:!px-3" type="time" aria-label={`${day} closing time`} disabled={schedule.closed} value={schedule.close} onChange={(event) => updateHour(day, 'close', event.target.value)} />
                    <label className="col-span-3 flex items-center gap-2 text-sm font-semibold text-slate-600 sm:col-span-1"><input type="checkbox" checked={Boolean(schedule.closed)} aria-label={`Closed on ${day}`} onChange={(event) => updateHour(day, 'closed', event.target.checked)} /> Closed</label>
                    {!schedule.closed && schedule.open === schedule.close && <p className="col-span-3 text-xs font-semibold text-amber-700 sm:col-span-4">Opening and closing times are the same, so customers see this day as closed.</p>}
                  </div>;
                })}
              </div>
            </section>
          </div>

          <aside className="space-y-6">
            <section className="rounded-3xl bg-ink p-6 text-white shadow-sm">
              <p className="text-xs font-bold uppercase tracking-[.18em] text-emerald-200">Order availability</p>
              <h2 className="mt-2 text-xl font-black">Current restaurant status</h2>
              {restaurant && <p className="mt-1 text-xs text-slate-300">Changes apply immediately.</p>}
              <div className="mt-5 grid gap-2" role="group" aria-label="Restaurant status">
                {(['OPEN', 'BUSY', 'CLOSED'] as const).map((status) => <button key={status} type="button" aria-pressed={form.status === status} disabled={statusSaving} onClick={() => void changeStatus(status)} className={`rounded-xl border px-4 py-3 text-left text-sm font-bold transition disabled:cursor-wait disabled:opacity-70 ${form.status === status ? 'border-emerald-300 bg-emerald-400 text-ink' : 'border-white/15 text-white hover:bg-white/10'}`}>
                  {status === 'OPEN' ? 'Open — accepting orders' : status === 'BUSY' ? 'Busy — longer wait times' : 'Closed — pause new orders'}
                </button>)}
              </div>
            </section>
            <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
              <SectionTitle eyebrow="Delivery" title="Order requirements" />
              <div className="mt-5 space-y-4">
                <label className="block text-sm font-bold text-slate-700">Delivery radius
                  <div className="relative mt-1"><input className="field !mb-0 !pr-12" type="number" min="1" max="50" step="0.5" value={form.deliveryRadiusKm} onChange={(event) => setForm({ ...form, deliveryRadiusKm: Number(event.target.value) })} /><span className="absolute right-4 top-3 text-sm text-slate-500">km</span></div>
                </label>
                <MoneyInput label="Minimum order" cents={form.minimumOrderCents} max={1000} onChange={(minimumOrderCents) => setForm({ ...form, minimumOrderCents })} />
              </div>
            </section>
            {error && <p className="rounded-2xl bg-red-50 p-4 text-sm font-medium text-red-700">{error}</p>}
            {notice && <p className="rounded-2xl bg-emerald-50 p-4 text-sm font-medium text-emerald-800">{notice}</p>}
            <button className="w-full rounded-2xl bg-brand px-5 py-4 font-bold text-white shadow-sm transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-60" disabled={saving}>{saving ? 'Saving settings…' : restaurant ? 'Save changes' : 'Create restaurant'}</button>
            {restaurant && <button type="button" className="w-full text-sm font-bold text-slate-500 hover:text-ink" onClick={() => setForm(profileToForm(restaurant))}>Discard unsaved changes</button>}
          </aside>
        </form> : restaurant ? <MenuManager key={restaurant.id} restaurantId={restaurant.id} /> : <div className="rounded-3xl border border-dashed border-slate-300 bg-white px-6 py-16 text-center shadow-sm"><p className="text-lg font-black">Create your restaurant profile first</p><p className="mt-2 text-slate-500">Save your restaurant details before adding categories and menu items.</p><button type="button" className="mt-5 rounded-xl bg-brand px-5 py-3 font-bold text-white" onClick={() => setWorkspace('profile')}>Complete restaurant profile</button></div>}
      </main>
    </div>
  );
}


function SectionTitle({ eyebrow, title, note }: { eyebrow: string; title: string; note?: string }) {
  return <div><p className="text-xs font-bold uppercase tracking-[.16em] text-brand">{eyebrow}</p><h2 className="mt-1 text-xl font-black text-ink">{title}</h2>{note && <p className="mt-1 text-sm text-slate-500">{note}</p>}</div>;
}


function Input({ label, value, onChange, required, placeholder }: { label: string; value: string; onChange: (value: string) => void; required?: boolean; placeholder?: string }) {
  return <label className="block text-sm font-bold text-slate-700">{label}<input className="field mt-1 !mb-0" value={value} required={required} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} /></label>;
}


type MenuOption = { id?: string; name: string; priceCents: number; isAvailable: boolean };

type MenuChoiceGroup = { id?: string; name: string; minSelections: number; maxSelections: number; isRequired: boolean; options: MenuOption[] };

type MenuDiscount = { discountType: 'PERCENTAGE' | 'FIXED_AMOUNT'; value: number; startsAt: string; endsAt?: string | null; isActive: boolean };

type ManagedMenuItem = {
  id: string; categoryId: string; name: string; description?: string | null; imageUrl?: string | null; basePriceCents: number;
  preparationTimeMinutes: number; isAvailable: boolean; displayOrder: number; variations: MenuChoiceGroup[]; addOnGroups: MenuChoiceGroup[]; discount: MenuDiscount | null;
};

type MenuCategory = { id: string; name: string; description?: string | null; displayOrder: number; isAvailable: boolean; items: ManagedMenuItem[] };

type MenuItemDraft = Omit<ManagedMenuItem, 'id' | 'description' | 'imageUrl'> & { description: string; imageUrl: string | null };

type MenuCategoryDraft = { name: string; description: string; isAvailable: boolean; displayOrder: number };


function dateTimeLocalValue(date: Date) {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}


const localDateTime = () => dateTimeLocalValue(new Date());

const blankOption = (): MenuOption => ({ name: '', priceCents: 0, isAvailable: true });

const blankChoiceGroup = (): MenuChoiceGroup => ({ name: '', minSelections: 0, maxSelections: 1, isRequired: false, options: [blankOption()] });

const blankCategory = (): MenuCategoryDraft => ({ name: '', description: '', isAvailable: true, displayOrder: 0 });

const blankMenuItem = (categoryId: string): MenuItemDraft => ({
  categoryId, name: '', description: '', imageUrl: null, basePriceCents: 0, preparationTimeMinutes: 15, isAvailable: true,
  displayOrder: 0, variations: [], addOnGroups: [], discount: null,
});


function menuItemToDraft(item: ManagedMenuItem): MenuItemDraft {
  return { ...item, description: item.description || '', imageUrl: item.imageUrl || null };
}


function toLocalControlValue(value?: string | null) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : dateTimeLocalValue(date);
}


function currentDiscountedPrice(item: ManagedMenuItem) {
  const discount = item.discount;
  if (!discount || !discount.isActive || new Date(discount.startsAt) > new Date() || (discount.endsAt && new Date(discount.endsAt) <= new Date())) return item.basePriceCents;
  return discount.discountType === 'PERCENTAGE'
    ? Math.max(0, Math.round(item.basePriceCents * (1 - discount.value / 100)))
    : Math.max(0, item.basePriceCents - discount.value);
}

/** Mirrors the API's discount rules, so problems show before saving. */
function discountProblem(discount: MenuDiscount | null, basePriceCents: number) {
  if (!discount) return '';
  if (!discount.startsAt || Number.isNaN(new Date(discount.startsAt).getTime())) return 'Choose when the discount starts.';
  if (discount.endsAt && Number.isNaN(new Date(discount.endsAt).getTime())) return 'The discount end time is not a valid date.';
  if (discount.endsAt && new Date(discount.endsAt) <= new Date(discount.startsAt)) return 'Discount end time must be after its start time.';
  if (!Number.isInteger(discount.value) || discount.value <= 0) return 'Enter a discount greater than zero.';
  if (discount.discountType === 'PERCENTAGE' && discount.value > 100) return 'A percentage discount cannot be more than 100%.';
  if (discount.discountType === 'FIXED_AMOUNT' && basePriceCents > 0 && discount.value >= basePriceCents) return 'A fixed discount must be less than the item price.';
  return '';
}


function MenuManager({ restaurantId }: { restaurantId: string }) {
  const [categories, setCategories] = useState<MenuCategory[] | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyKey, setBusyKey] = useState('');
  const [categoryEditor, setCategoryEditor] = useState<{ category?: MenuCategory } | null>(null);
  const [itemEditor, setItemEditor] = useState<{ item?: ManagedMenuItem; categoryId: string } | null>(null);

  async function loadMenu() {
    setError('');
    try {
      const response = await api<{ categories: MenuCategory[] }>(ownerPath('/owner/menu', restaurantId));
      setCategories(response.categories);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to load menu.');
    }
  }

  // The parent remounts this component (key) when the owner switches restaurants.
  useEffect(() => { void loadMenu(); }, [restaurantId]);

  async function runOnce(key: string, task: () => Promise<void>) {
    if (busyKey) return;
    setBusyKey(key);
    setError(''); setNotice('');
    try { await task(); } finally { setBusyKey(''); }
  }

  async function deleteCategory(category: MenuCategory) {
    if (!window.confirm(`Delete “${category.name}”? Categories with menu items cannot be deleted.`)) return;
    await runOnce(`category-${category.id}`, async () => {
      try {
        await api(ownerPath(`/owner/menu/categories/${category.id}`, restaurantId), { method: 'DELETE' });
        setNotice('Category deleted.');
        await loadMenu();
      } catch (requestError) { setError(requestError instanceof Error ? requestError.message : 'Unable to delete category.'); }
    });
  }

  async function deleteItem(item: ManagedMenuItem) {
    if (!window.confirm(`Delete “${item.name}”? This cannot be undone. To hide it for now, mark it sold out instead.`)) return;
    await runOnce(`item-${item.id}`, async () => {
      try {
        await api(ownerPath(`/owner/menu/items/${item.id}`, restaurantId), { method: 'DELETE' });
        setNotice('Menu item deleted.');
        await loadMenu();
      } catch (requestError) { setError(requestError instanceof Error ? requestError.message : 'Unable to delete item.'); }
    });
  }

  async function toggleAvailability(item: ManagedMenuItem) {
    await runOnce(`item-${item.id}`, async () => {
      try {
        await api(ownerPath(`/owner/menu/items/${item.id}/availability`, restaurantId), { method: 'PATCH', body: JSON.stringify({ isAvailable: !item.isAvailable }) });
        setCategories((current) => (current || []).map((category) => ({
          ...category,
          items: category.items.map((entry) => (entry.id === item.id ? { ...entry, isAvailable: !item.isAvailable } : entry)),
        })));
        setNotice(item.isAvailable ? `${item.name} is marked sold out and hidden from customers.` : `${item.name} is back on the menu.`);
      } catch (requestError) { setError(requestError instanceof Error ? requestError.message : 'Unable to change availability.'); }
    });
  }

  async function notifyPromotion(item: ManagedMenuItem) {
    if (!window.confirm(`Notify customers about the promotion on “${item.name}”?`)) return;
    await runOnce(`item-${item.id}`, async () => {
      try {
        const response = await api<{ promotionRecipientCount: number }>(ownerPath(`/owner/menu/items/${item.id}/promotion/notify`, restaurantId), { method: 'POST' });
        setNotice(`Promotion sent to ${response.promotionRecipientCount} customer${response.promotionRecipientCount === 1 ? '' : 's'}.`);
      } catch (requestError) { setError(requestError instanceof Error ? requestError.message : 'Unable to notify customers about this promotion.'); }
    });
  }

  const allItems = categories?.flatMap((category) => category.items) || [];
  const availableItems = allItems.filter((item) => item.isAvailable).length;
  return (
    <div>
      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <MenuStat label="Menu categories" value={String(categories?.length || 0)} note="Organize the customer menu" />
        <MenuStat label="Available items" value={String(availableItems)} note={`${allItems.length - availableItems} currently hidden`} />
        <MenuStat label="Active promotions" value={String(allItems.filter((item) => currentDiscountedPrice(item) < item.basePriceCents).length)} note="Live item-level discounts" />
      </div>
      <div className="mb-6 flex flex-col justify-between gap-4 rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200 sm:flex-row sm:items-center sm:p-6">
        <div><p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Menu catalogue</p><h2 className="mt-1 text-xl font-black">Items with real pricing & choices</h2></div>
        <button type="button" className="rounded-xl bg-brand px-4 py-3 text-sm font-bold text-white transition hover:bg-emerald-800" onClick={() => setCategoryEditor({})}>Add category</button>
      </div>
      {error && <p className="mb-5 rounded-2xl bg-red-50 p-4 text-sm font-medium text-red-700">{error}</p>}
      {notice && <p className="mb-5 rounded-2xl bg-emerald-50 p-4 text-sm font-medium text-emerald-800">{notice}</p>}
      {!categories ? <div className="rounded-3xl bg-white p-12 text-center text-slate-500 shadow-sm">Loading menu catalogue…</div> : categories.length === 0 ? (
        <div className="rounded-3xl border border-dashed border-slate-300 bg-white px-6 py-16 text-center shadow-sm"><p className="text-xl font-black">Start with a menu category</p><p className="mx-auto mt-2 max-w-md text-slate-500">Create categories such as Mains, Drinks, or Desserts, then add individual items with their own pricing and options.</p><button type="button" className="mt-5 rounded-xl bg-brand px-5 py-3 font-bold text-white" onClick={() => setCategoryEditor({})}>Create first category</button></div>
      ) : <div className="space-y-5">
        {categories.map((category) => <section key={category.id} className="overflow-hidden rounded-3xl bg-white shadow-sm ring-1 ring-slate-200">
          <div className="flex flex-col justify-between gap-4 border-b border-slate-100 p-5 sm:flex-row sm:items-center sm:px-6">
            <div className="min-w-0"><div className="flex items-center gap-3"><h3 className="truncate text-lg font-black">{category.name}</h3><span className={`rounded-full px-2.5 py-1 text-xs font-bold ${category.isAvailable ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-600'}`}>{category.isAvailable ? 'Visible' : 'Hidden'}</span></div>{category.description && <p className="mt-1 text-sm text-slate-500">{category.description}</p>}</div>
            <div className="flex gap-2"><button type="button" className="rounded-lg px-3 py-2 text-sm font-bold text-slate-600 hover:bg-slate-100" onClick={() => setCategoryEditor({ category })}>Edit</button><button type="button" className="rounded-lg px-3 py-2 text-sm font-bold text-red-600 hover:bg-red-50" onClick={() => void deleteCategory(category)}>Delete</button><button type="button" className="rounded-xl bg-brand px-3 py-2 text-sm font-bold text-white hover:bg-emerald-800" onClick={() => setItemEditor({ categoryId: category.id })}>Add item</button></div>
          </div>
          {category.items.length === 0 ? <p className="p-6 text-sm text-slate-500">No menu items in this category yet.</p> : <div className="divide-y divide-slate-100">
            {category.items.map((item) => <MenuItemRow key={item.id} item={item} busy={busyKey === `item-${item.id}`} onEdit={() => setItemEditor({ item, categoryId: category.id })} onDelete={() => void deleteItem(item)} onToggleAvailability={() => void toggleAvailability(item)} onNotifyPromotion={() => void notifyPromotion(item)} />)}
          </div>}
        </section>)}
      </div>}
      {categoryEditor && <CategoryEditor restaurantId={restaurantId} category={categoryEditor.category} onClose={() => setCategoryEditor(null)} onSaved={(message) => { setCategoryEditor(null); setNotice(message); void loadMenu(); }} />}
      {itemEditor && <MenuItemEditor restaurantId={restaurantId} key={itemEditor.item?.id || `new-${itemEditor.categoryId}`} item={itemEditor.item} categoryId={itemEditor.categoryId} categories={categories || []} onClose={() => setItemEditor(null)} onSaved={(message) => { setItemEditor(null); setNotice(message); void loadMenu(); }} />}
    </div>
  );
}


function MenuStat({ label, value, note }: { label: string; value: string; note: string }) {
  return <div className="rounded-2xl bg-white p-5 shadow-sm ring-1 ring-slate-200"><p className="text-sm font-medium text-slate-500">{label}</p><p className="mt-2 text-3xl font-black">{value}</p><p className="mt-1 text-xs text-slate-400">{note}</p></div>;
}


function MenuItemRow({ item, busy, onEdit, onDelete, onToggleAvailability, onNotifyPromotion }: { item: ManagedMenuItem; busy: boolean; onEdit: () => void; onDelete: () => void; onToggleAvailability: () => void; onNotifyPromotion: () => void }) {
  const salePrice = currentDiscountedPrice(item);
  const discount = item.discount;
  const canNotifyPromotion = Boolean(discount?.isActive && (!discount.endsAt || new Date(discount.endsAt) > new Date()));
  return <div className={`flex flex-wrap gap-4 p-5 sm:flex-nowrap sm:items-center sm:px-6 ${item.isAvailable ? '' : 'bg-slate-50'}`}>
    <div className={`grid h-16 w-16 shrink-0 place-items-center overflow-hidden rounded-2xl bg-sage font-black text-brand ${item.isAvailable ? '' : 'opacity-60 grayscale'}`}>{item.imageUrl ? <img src={item.imageUrl} alt="" className="h-full w-full object-cover" /> : item.name.slice(0, 1).toUpperCase()}</div>
    <div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><p className="font-black">{item.name}</p><span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${item.isAvailable ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-700'}`}>{item.isAvailable ? 'Available' : 'Sold out'}</span>{salePrice < item.basePriceCents && <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[11px] font-bold text-rose-700">{discount?.discountType === 'PERCENTAGE' ? `${discount.value}% off` : 'Sale'}</span>}</div><p className="mt-1 line-clamp-1 text-sm text-slate-500">{item.description || 'No description yet.'}</p><p className="mt-1 text-sm font-black text-brand">{money.format(salePrice / 100)}{salePrice < item.basePriceCents && <span className="ml-2 text-xs font-normal text-slate-400 line-through">{money.format(item.basePriceCents / 100)}</span>}</p><p className="mt-1 text-xs font-semibold text-slate-400">{item.preparationTimeMinutes} min prep · {item.variations.length} variation group{item.variations.length === 1 ? '' : 's'} · {item.addOnGroups.length} add-on group{item.addOnGroups.length === 1 ? '' : 's'}</p></div>
    <div className="flex w-full shrink-0 flex-wrap gap-1 sm:w-auto sm:flex-col">
      <button type="button" disabled={busy} className={`rounded-lg px-2 py-1.5 text-sm font-bold disabled:opacity-50 ${item.isAvailable ? 'text-slate-700 hover:bg-slate-100' : 'text-emerald-800 hover:bg-emerald-50'}`} onClick={onToggleAvailability}>{item.isAvailable ? 'Mark sold out' : 'Back in stock'}</button>
      {canNotifyPromotion && <button type="button" disabled={busy} className="rounded-lg px-2 py-1.5 text-sm font-bold text-amber-700 hover:bg-amber-50 disabled:opacity-50" onClick={onNotifyPromotion}>Notify customers</button>}
      <button type="button" disabled={busy} className="rounded-lg px-2 py-1.5 text-sm font-bold text-brand hover:bg-sage disabled:opacity-50" onClick={onEdit}>Edit</button>
      <button type="button" disabled={busy} className="rounded-lg px-2 py-1.5 text-sm font-bold text-red-600 hover:bg-red-50 disabled:opacity-50" onClick={onDelete}>Delete</button>
    </div>
  </div>;
}


function CategoryEditor({ restaurantId, category, onClose, onSaved }: { restaurantId: string; category?: MenuCategory; onClose: () => void; onSaved: (message: string) => void }) {
  const [form, setForm] = useState<MenuCategoryDraft>(category ? { name: category.name, description: category.description || '', isAvailable: category.isAvailable, displayOrder: category.displayOrder } : blankCategory());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSaving(true); setError('');
    try {
      await api(ownerPath(category ? `/owner/menu/categories/${category.id}` : '/owner/menu/categories', restaurantId), { method: category ? 'PUT' : 'POST', body: JSON.stringify(form) });
      onSaved(category ? 'Category updated.' : 'Category created.');
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : 'Unable to save category.'); } finally { setSaving(false); }
  }
  return <Modal title={category ? 'Edit menu category' : 'New menu category'} onClose={onClose}>
    <form onSubmit={save} className="space-y-4"><label className="block text-sm font-bold text-slate-700">Category name<input className="field mt-1 !mb-0" required minLength={2} maxLength={80} value={form.name} placeholder="e.g. Signature Mains" onChange={(event) => setForm({ ...form, name: event.target.value })} /></label><label className="block text-sm font-bold text-slate-700">Short description <span className="font-normal text-slate-400">(optional)</span><textarea className="field mt-1 min-h-20 !mb-0" maxLength={300} value={form.description} placeholder="A short introduction for this category" onChange={(event) => setForm({ ...form, description: event.target.value })} /></label><div className="grid grid-cols-2 gap-4"><label className="block text-sm font-bold text-slate-700">Display order<input className="field mt-1 !mb-0" type="number" min="0" value={form.displayOrder} onChange={(event) => setForm({ ...form, displayOrder: Number(event.target.value) })} /></label><label className="flex items-center gap-2 self-end pb-3 text-sm font-bold text-slate-700"><input type="checkbox" checked={form.isAvailable} onChange={(event) => setForm({ ...form, isAvailable: event.target.checked })} /> Visible to customers</label></div>{error && <p className="rounded-xl bg-red-50 p-4 text-sm font-medium text-red-700" role="alert">{error}</p>}<ModalActions saving={saving} submitLabel={category ? 'Save category' : 'Create category'} onClose={onClose} /></form>
  </Modal>;
}


function MenuItemEditor({ restaurantId, item, categoryId, categories, onClose, onSaved }: { restaurantId: string; item?: ManagedMenuItem; categoryId: string; categories: MenuCategory[]; onClose: () => void; onSaved: (message: string) => void }) {
  const [form, setForm] = useState<MenuItemDraft>(item ? menuItemToDraft(item) : blankMenuItem(categoryId));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  function updateGroups(key: 'variations' | 'addOnGroups', groups: MenuChoiceGroup[]) { setForm((current) => ({ ...current, [key]: groups })); }
  async function readImage(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setError('');
    try {
      const dataUrl = await prepareImageUpload(file, { maxDimension: 1200 });
      setForm((current) => ({ ...current, imageUrl: dataUrl }));
    } catch (imageError) { setError(imageErrorMessage(imageError)); }
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError('');
    const invalidGroup = [...form.variations, ...form.addOnGroups].find((group) => !group.name.trim() || group.options.some((option) => !option.name.trim()) || group.minSelections > group.maxSelections || (group.isRequired && group.minSelections === 0));
    if (invalidGroup) { setError('Each choice group needs a name, named options, and valid selection limits.'); return; }
    const unreachableGroup = [...form.variations, ...form.addOnGroups].find((group) => group.minSelections > group.options.filter((option) => option.isAvailable).length);
    if (unreachableGroup) { setError(`“${unreachableGroup.name}” needs at least ${unreachableGroup.minSelections} available option${unreachableGroup.minSelections === 1 ? '' : 's'}, or customers can never order this item.`); return; }
    const discountError = discountProblem(form.discount, form.basePriceCents);
    if (discountError) { setError(discountError); return; }
    setSaving(true);
    try {
      const payload = { ...form, discount: form.discount ? { ...form.discount, startsAt: new Date(form.discount.startsAt).toISOString(), endsAt: form.discount.endsAt ? new Date(form.discount.endsAt).toISOString() : null } : null };
      const response = await api<{ promotionRecipientCount?: number }>(ownerPath(item ? `/owner/menu/items/${item.id}` : '/owner/menu/items', restaurantId), { method: item ? 'PUT' : 'POST', body: JSON.stringify(payload) });
      const baseMessage = item ? 'Menu item updated.' : 'Menu item added to your catalogue.';
      const promotionMessage = response.promotionRecipientCount
        ? ` Promotion sent to ${response.promotionRecipientCount} customer${response.promotionRecipientCount === 1 ? '' : 's'}.`
        : '';
      onSaved(`${baseMessage}${promotionMessage}`);
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : 'Unable to save menu item.'); } finally { setSaving(false); }
  }
  return <Modal title={item ? 'Edit menu item' : 'Add menu item'} onClose={onClose} wide>
    <form onSubmit={save} className="space-y-7"><div className="grid gap-5 md:grid-cols-[150px_1fr]"><div className="relative grid h-36 place-items-center overflow-hidden rounded-2xl bg-sage text-4xl font-black text-brand">{form.imageUrl ? <img src={form.imageUrl} alt="Item preview" className="h-full w-full object-cover" /> : form.name.slice(0, 1).toUpperCase() || 'M'}{form.imageUrl && <button type="button" className="absolute right-2 top-2 rounded-lg bg-ink/80 px-2 py-1 text-[11px] font-bold text-white hover:bg-ink" onClick={() => setForm({ ...form, imageUrl: null })}>Remove</button>}<label className="absolute inset-x-2 bottom-2 cursor-pointer rounded-lg bg-white/95 px-2 py-1.5 text-center text-xs font-bold text-ink shadow-sm">{form.imageUrl ? 'Change image' : 'Upload image'}<input className="sr-only" type="file" accept="image/png,image/jpeg,image/webp" onChange={readImage} /></label></div><div className="grid gap-4 sm:grid-cols-2"><label className="block text-sm font-bold text-slate-700">Item name<input className="field mt-1 !mb-0" required value={form.name} placeholder="e.g. Charcoal chicken bowl" onChange={(event) => setForm({ ...form, name: event.target.value })} /></label><label className="block text-sm font-bold text-slate-700">Menu category<select className="field mt-1 !mb-0 bg-white" value={form.categoryId} onChange={(event) => setForm({ ...form, categoryId: event.target.value })}>{categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}</select></label><label className="block text-sm font-bold text-slate-700 sm:col-span-2">Description <span className="font-normal text-slate-400">(optional)</span><textarea className="field mt-1 min-h-20 !mb-0" maxLength={1000} value={form.description} placeholder="Describe the dish, ingredients, and serving size." onChange={(event) => setForm({ ...form, description: event.target.value })} /></label></div></div>
      <section className="rounded-2xl bg-cream p-5"><p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Pricing & availability</p><div className="mt-4 grid gap-4 sm:grid-cols-4"><MoneyInput label="Base price" cents={form.basePriceCents} onChange={(basePriceCents) => setForm({ ...form, basePriceCents })} /><label className="block text-sm font-bold text-slate-700">Preparation time<div className="relative mt-1"><input className="field !mb-0 !pr-12" type="number" min="1" max="240" value={form.preparationTimeMinutes} onChange={(event) => setForm({ ...form, preparationTimeMinutes: Number(event.target.value) })} /><span className="absolute right-4 top-3 text-sm text-slate-500">min</span></div></label><label className="block text-sm font-bold text-slate-700">Display order<input className="field mt-1 !mb-0" type="number" min="0" value={form.displayOrder} onChange={(event) => setForm({ ...form, displayOrder: Number(event.target.value) })} /></label><label className="flex items-center gap-2 self-end pb-3 text-sm font-bold text-slate-700"><input type="checkbox" checked={form.isAvailable} onChange={(event) => setForm({ ...form, isAvailable: event.target.checked })} /> Available to order</label></div></section>
      <ChoiceGroupEditor title="Variations" description="Let customers choose sizes, spice levels, or other required configurations." groups={form.variations} onChange={(groups) => updateGroups('variations', groups)} />
      <ChoiceGroupEditor title="Add-ons" description="Offer optional extras such as drinks, toppings, or sides." groups={form.addOnGroups} onChange={(groups) => updateGroups('addOnGroups', groups)} />
      <DiscountEditor discount={form.discount} basePriceCents={form.basePriceCents} onChange={(discount) => setForm({ ...form, discount })} />
      {error && <p className="rounded-xl bg-red-50 p-4 text-sm font-medium text-red-700">{error}</p>}<ModalActions saving={saving} submitLabel={item ? 'Save item changes' : 'Add menu item'} onClose={onClose} />
    </form>
  </Modal>;
}


function MoneyInput({ label, cents, onChange, max = 10000 }: { label: string; cents: number; onChange: (cents: number) => void; max?: number }) {
  // The field keeps the text being typed, so "15.9" is not reformatted to "15.90" mid-keystroke
  // (which made some prices impossible to type). It tidies up when the field loses focus.
  const [text, setText] = useState(() => (cents / 100).toFixed(2));
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setText((cents / 100).toFixed(2));
  }, [cents, focused]);
  const input = (
    <div className="relative mt-1">
      <span className="absolute left-4 top-3 text-sm text-slate-500">RM</span>
      <input
        className="field !mb-0 !pl-12"
        type="text"
        inputMode="decimal"
        aria-label={label ? undefined : 'Price in ringgit'}
        value={text}
        onFocus={() => setFocused(true)}
        onBlur={() => { setFocused(false); setText((cents / 100).toFixed(2)); }}
        onChange={(event) => {
          const next = event.target.value.replace(/[^\d.]/g, '');
          if (!/^\d*(\.\d{0,2})?$/.test(next)) return;
          setText(next);
          const value = Math.min(max, Number(next || 0));
          if (Number.isFinite(value)) onChange(Math.round(value * 100));
        }}
      />
    </div>
  );
  return label ? <label className="block text-sm font-bold text-slate-700">{label}{input}</label> : input;
}


function ChoiceGroupEditor({ title, description, groups, onChange }: { title: string; description: string; groups: MenuChoiceGroup[]; onChange: (groups: MenuChoiceGroup[]) => void }) {
  function updateGroup(index: number, changes: Partial<MenuChoiceGroup>) { onChange(groups.map((group, groupIndex) => groupIndex === index ? { ...group, ...changes } : group)); }
  function updateOption(groupIndex: number, optionIndex: number, changes: Partial<MenuOption>) { onChange(groups.map((group, index) => index === groupIndex ? { ...group, options: group.options.map((option, optionIndexValue) => optionIndexValue === optionIndex ? { ...option, ...changes } : option) } : group)); }
  return <section className="rounded-2xl border border-slate-200 p-5"><div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start"><div><p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Customer choices</p><h3 className="mt-1 text-lg font-black">{title}</h3><p className="mt-1 text-sm text-slate-500">{description}</p></div><button type="button" className="rounded-xl border border-brand px-3 py-2 text-sm font-bold text-brand hover:bg-sage" onClick={() => onChange([...groups, blankChoiceGroup()])}>Add group</button></div>{groups.length === 0 ? <p className="mt-5 rounded-xl bg-slate-50 p-4 text-sm text-slate-500">No {title.toLowerCase()} yet.</p> : <div className="mt-5 space-y-4">{groups.map((group, groupIndex) => <div key={groupIndex} className="rounded-xl bg-slate-50 p-4"><div className="grid gap-3 sm:grid-cols-[1fr_105px_105px_auto]"><label className="block text-sm font-bold text-slate-700">Group name<input className="field mt-1 !mb-0" value={group.name} placeholder={title === 'Variations' ? 'e.g. Choose your size' : 'e.g. Extras'} onChange={(event) => updateGroup(groupIndex, { name: event.target.value })} /></label><label className="block text-sm font-bold text-slate-700">Min<select className="field mt-1 !mb-0 bg-white" value={group.minSelections} onChange={(event) => updateGroup(groupIndex, { minSelections: Number(event.target.value) })}>{[0, 1, 2, 3, 4, 5].map((value) => <option key={value} value={value}>{value}</option>)}</select></label><label className="block text-sm font-bold text-slate-700">Max<select className="field mt-1 !mb-0 bg-white" value={group.maxSelections} onChange={(event) => updateGroup(groupIndex, { maxSelections: Number(event.target.value) })}>{[1, 2, 3, 4, 5, 6].map((value) => <option key={value} value={value}>{value}</option>)}</select></label><button type="button" className="self-end rounded-lg px-2 py-3 text-sm font-bold text-red-600 hover:bg-red-100" onClick={() => onChange(groups.filter((_, index) => index !== groupIndex))}>Remove</button></div><label className="mt-3 flex items-center gap-2 text-sm font-bold text-slate-700"><input type="checkbox" checked={group.isRequired} onChange={(event) => updateGroup(groupIndex, { isRequired: event.target.checked, minSelections: event.target.checked ? Math.max(1, group.minSelections) : 0 })} /> Required choice</label><div className="mt-4 space-y-2">{group.options.map((option, optionIndex) => <div key={optionIndex} className="grid gap-2 sm:grid-cols-[1fr_130px_auto_auto]"><input className="field !mb-0" value={option.name} placeholder="Option name" aria-label={`Option ${optionIndex + 1} name`} onChange={(event) => updateOption(groupIndex, optionIndex, { name: event.target.value })} /><MoneyInput label="" cents={option.priceCents} onChange={(priceCents) => updateOption(groupIndex, optionIndex, { priceCents })} /><label className="flex items-center gap-2 self-center text-xs font-bold text-slate-600"><input type="checkbox" checked={option.isAvailable} onChange={(event) => updateOption(groupIndex, optionIndex, { isAvailable: event.target.checked })} /> Available</label><button type="button" className="rounded-lg px-2 text-sm font-bold text-red-600 hover:bg-red-100" aria-label={`Remove option ${option.name || optionIndex + 1}`} disabled={group.options.length === 1} onClick={() => updateGroup(groupIndex, { options: group.options.filter((_, index) => index !== optionIndex) })}>×</button></div>)}<button type="button" className="mt-1 text-sm font-bold text-brand hover:underline" onClick={() => updateGroup(groupIndex, { options: [...group.options, blankOption()] })}>+ Add option</button></div></div>)}</div>}</section>;
}


function DiscountEditor({ discount, basePriceCents, onChange }: { discount: MenuDiscount | null; basePriceCents: number; onChange: (discount: MenuDiscount | null) => void }) {
  const enabled = Boolean(discount);
  const setEnabled = (value: boolean) => onChange(value ? { discountType: 'PERCENTAGE', value: 10, startsAt: localDateTime(), endsAt: null, isActive: true } : null);
  return <section className="rounded-2xl border border-rose-100 bg-rose-50/50 p-5"><div className="flex items-start justify-between gap-4"><div><p className="text-xs font-bold uppercase tracking-[.16em] text-rose-600">Promotion</p><h3 className="mt-1 text-lg font-black">Item discount</h3><p className="mt-1 text-sm text-slate-500">Set a live or scheduled promotional price for this item.</p></div><label className="flex items-center gap-2 text-sm font-bold text-slate-700"><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} /> Enable</label></div>{discount && <div className="mt-5 grid gap-4 sm:grid-cols-2"><label className="block text-sm font-bold text-slate-700">Discount type<select className="field mt-1 !mb-0 bg-white" value={discount.discountType} onChange={(event) => onChange({ ...discount, discountType: event.target.value as MenuDiscount['discountType'], value: event.target.value === 'PERCENTAGE' ? Math.min(discount.value, 100) : discount.value })}><option value="PERCENTAGE">Percentage off</option><option value="FIXED_AMOUNT">Fixed amount off</option></select></label>{discount.discountType === 'PERCENTAGE' ? <label className="block text-sm font-bold text-slate-700">Percentage<input className="field mt-1 !mb-0" type="number" min="1" max="100" value={discount.value} onChange={(event) => onChange({ ...discount, value: Number(event.target.value) })} /></label> : <MoneyInput label="Amount off" cents={discount.value} onChange={(value) => onChange({ ...discount, value })} />}<label className="block text-sm font-bold text-slate-700">Starts<input className="field mt-1 !mb-0" type="datetime-local" value={toLocalControlValue(discount.startsAt)} onChange={(event) => onChange({ ...discount, startsAt: event.target.value })} /></label><label className="block text-sm font-bold text-slate-700">Ends <span className="font-normal text-slate-400">(optional)</span><input className="field mt-1 !mb-0" type="datetime-local" value={toLocalControlValue(discount.endsAt)} onChange={(event) => onChange({ ...discount, endsAt: event.target.value || null })} /></label><label className="flex items-center gap-2 text-sm font-bold text-slate-700 sm:col-span-2"><input type="checkbox" checked={discount.isActive} onChange={(event) => onChange({ ...discount, isActive: event.target.checked })} /> Promotion is active</label><p className="sm:col-span-2 rounded-xl bg-white px-4 py-3 text-sm font-bold text-rose-700">Customer price: {money.format((discount.discountType === 'PERCENTAGE' ? Math.max(0, Math.round(basePriceCents * (1 - discount.value / 100))) : Math.max(0, basePriceCents - discount.value)) / 100)}</p>{discountProblem(discount, basePriceCents) && <p className="sm:col-span-2 rounded-xl bg-red-50 px-4 py-3 text-sm font-semibold text-red-700" role="alert">{discountProblem(discount, basePriceCents)}</p>}</div>}</section>;
}


function ModalActions({ saving, submitLabel, onClose }: { saving: boolean; submitLabel: string; onClose: () => void }) {
  return <div className="flex flex-col-reverse gap-3 border-t border-slate-100 pt-5 sm:flex-row sm:justify-end"><button type="button" className="rounded-xl px-5 py-3 text-sm font-bold text-slate-600 hover:bg-slate-100" onClick={onClose}>Cancel</button><button className="rounded-xl bg-brand px-5 py-3 text-sm font-bold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-60" disabled={saving}>{saving ? 'Saving…' : submitLabel}</button></div>;
}
