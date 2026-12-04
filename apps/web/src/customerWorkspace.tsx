import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { AddressesPanel, clearSavedCart, FavoritesPanel, LoyaltyPanel, OrdersPanel, PaymentsPanel, RestaurantMenuPanel, resumeCardCheckout, ReviewsPanel } from './account';
import { NotificationsPanel } from './notifications';
import { CustomerSupportPanel } from './support';
import { type CustomerUser, Brand } from './shared';
import { useResendVerification } from './authScreens';
import { isUuid, usePolling } from './live';

const customerTabs = [
  { id: 'overview', label: 'Overview' },
  { id: 'restaurants', label: 'Order food' },
  { id: 'orders', label: 'Orders' },
  { id: 'addresses', label: 'Addresses' },
  { id: 'favorites', label: 'Favorites' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'loyalty', label: 'Loyalty' },
  { id: 'reviews', label: 'Reviews' },
  { id: 'payments', label: 'Payments' },
  { id: 'support', label: 'Support' },
] as const;
type CustomerTab = (typeof customerTabs)[number]['id'];


export function CustomerDashboard({
  user,
  onNavigate,
  onUserRefresh,
  onSignOut,
}: {
  user: CustomerUser;
  onNavigate: (path: string) => void;
  onUserRefresh: () => void;
  onSignOut: () => void;
}) {
  const [tab, setTab] = useState<CustomerTab>('overview');
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const [checkoutNotice, setCheckoutNotice] = useState<{ tone: 'success' | 'info' | 'error'; message: string } | null>(null);
  // The order a support request starts from when the customer chose "Get help" on it.
  const [supportOrderId, setSupportOrderId] = useState<string | null>(null);
  // Bumped to reload the order list, for example once a Stripe payment is confirmed.
  const [ordersVersion, setOrdersVersion] = useState(0);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const checkout = params.get('checkout');
    const sessionId = params.get('session_id');
    const orderId = params.get('order');
    if (!checkout) return;
    window.history.replaceState({}, '', window.location.pathname);
    const cartOwner = user.id || user.email;
    // No "still mounted" flag here: React's development double-run of effects would drop the
    // result, because the first run already removed the query string.
    void (async () => {
      if (checkout === 'success') {
        setTab('orders');
        if (!sessionId) {
          // Stripe only sends customers to the success page after they complete checkout.
          clearSavedCart(cartOwner);
          setCheckoutNotice({ tone: 'info', message: 'Checking your payment. Your order appears below once Stripe confirms it.' });
          return;
        }
        setCheckoutNotice({ tone: 'info', message: 'Checking your payment with Stripe…' });
        try {
          const response = await api<{ order?: { paymentStatus?: string; status?: string } }>('/orders/stripe/sync', { method: 'POST', body: JSON.stringify({ sessionId }) });
          const paymentStatus = response.order?.paymentStatus;
          // Keep the saved cart only when the order did not go ahead, so the customer can try again.
          if (response.order?.status !== 'CANCELLED') clearSavedCart(cartOwner);
          setCheckoutNotice(
            paymentStatus === 'PAID'
              ? { tone: 'success', message: 'Payment received. Your order is with the restaurant.' }
              : paymentStatus === 'REFUND_PENDING' || paymentStatus === 'REFUNDED'
                ? { tone: 'info', message: 'Your payment arrived after the order was cancelled, so it is being refunded in full.' }
                : response.order?.status === 'CANCELLED'
                  ? { tone: 'error', message: 'This checkout expired before payment, so the order was cancelled. You were not charged.' }
                  : { tone: 'info', message: 'Stripe is still confirming your payment. Your order updates below as soon as it does.' },
          );
        } catch {
          // The webhook may still record the payment; the order list shows the outcome.
          clearSavedCart(cartOwner);
          setCheckoutNotice({ tone: 'info', message: 'We could not confirm your payment yet. Your order updates below once Stripe confirms it.' });
        }
        // The order list opened before the payment was confirmed; load it again.
        setOrdersVersion((version) => version + 1);
        return;
      }
      if (checkout === 'cancelled') {
        // The order id comes from the URL, so only a well-formed id is sent to the API.
        if (!isUuid(orderId)) {
          setTab('restaurants');
          setCheckoutNotice({ tone: 'info', message: 'Stripe checkout was cancelled. No payment was taken.' });
          return;
        }
        // The tab opens only after the outcome is known, so the saved cart is not reopened
        // for an order that turns out to be paid.
        try {
          await api(`/orders/${encodeURIComponent(orderId)}/cancel-unpaid`, { method: 'POST' });
          setTab('restaurants');
          setCheckoutNotice({ tone: 'info', message: 'Stripe checkout was cancelled. No payment was taken, and your cart is still saved.' });
        } catch (requestError) {
          if (requestError instanceof ApiError && requestError.status === 409) {
            clearSavedCart(cartOwner);
            setTab('orders');
            setCheckoutNotice({ tone: 'success', message: 'Your payment had already gone through, so the order was kept. It is with the restaurant.' });
          } else {
            setTab('restaurants');
            setCheckoutNotice({ tone: 'info', message: 'Stripe checkout was cancelled. No payment was taken.' });
          }
        }
      }
    })();
  }, []);

  const refreshUnread = () =>
    api<{ unreadCount: number }>('/notifications?limit=1')
      .then((response) => setUnreadNotifications(response.unreadCount))
      .catch(() => undefined);

  const firstTabRender = useRef(true);
  useEffect(() => {
    void refreshUnread();
    // Loyalty points and email verification can change while the customer is away from the
    // overview. The first render already has a fresh account from sign-in.
    if (firstTabRender.current) firstTabRender.current = false;
    else if (tab === 'overview') onUserRefresh();
  }, [tab]);

  usePolling(refreshUnread, 60_000);

  return (
    <div className="min-h-screen bg-cream text-ink">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-sage bg-white px-4 py-4 sm:px-6 sm:py-5">
        <Brand />
        <div className="flex flex-wrap items-center gap-2">
          {user.isAuthorityAdmin && <button type="button" className="rounded-full border border-sage px-4 py-2 text-sm font-semibold transition hover:bg-sage" onClick={() => onNavigate('/authority/riders')}>Authority workspace</button>}
          <button type="button" className="relative grid h-10 w-10 place-items-center rounded-full border border-sage text-lg text-brand transition hover:bg-sage" aria-label={unreadNotifications > 0 ? `Open notifications, ${unreadNotifications} unread` : 'Open notifications'} onClick={() => setTab('notifications')}>
            ◔
            {unreadNotifications > 0 && <span className="absolute -right-1 -top-1 grid min-h-5 min-w-5 place-items-center rounded-full bg-rose-500 px-1 text-[10px] font-black text-white" aria-hidden="true">{unreadNotifications > 9 ? '9+' : unreadNotifications}</span>}
          </button>
          <button type="button" className="rounded-full border border-sage px-4 py-2 text-sm font-semibold transition hover:bg-sage" onClick={onSignOut}>Sign out</button>
        </div>
      </header>
      <main className="mx-auto flex max-w-6xl gap-8 px-4 py-8 sm:px-6 sm:py-10 max-md:flex-col">
        <nav className="w-56 shrink-0 max-md:w-full" aria-label="My account">
          <p className="mb-5 text-xs font-bold uppercase tracking-widest text-slate-400 max-md:mb-2">My account</p>
          <div className="flex gap-1 overflow-x-auto pb-1 [scrollbar-width:none] md:block md:overflow-visible md:pb-0">
            {customerTabs.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  // Opening Support from the menu starts a general request, not one about an earlier order.
                  if (item.id === 'support') setSupportOrderId(null);
                  setTab(item.id);
                }}
                aria-current={tab === item.id ? 'page' : undefined}
                className={`mb-1 block shrink-0 whitespace-nowrap rounded-xl px-4 py-3 text-left transition max-md:py-2.5 md:w-full ${
                  tab === item.id ? 'bg-brand font-semibold text-white' : 'hover:bg-sage'
                }`}
              >
                {item.label}
                {item.id === 'notifications' && unreadNotifications > 0 && <span className="ml-2 rounded-full bg-rose-500 px-1.5 text-[10px] font-black text-white">{unreadNotifications > 9 ? '9+' : unreadNotifications}</span>}
              </button>
            ))}
          </div>
        </nav>
        <section className="min-w-0 flex-1">
          <p className="text-sm text-slate-500">Welcome back</p>
          <h1 className="mb-5 text-3xl font-black sm:text-4xl">{user.fullName}</h1>
          {checkoutNotice && (
            <div className={`mb-5 flex items-start justify-between gap-3 rounded-xl p-3 text-sm font-semibold ${checkoutNotice.tone === 'error' ? 'bg-red-50 text-red-800' : checkoutNotice.tone === 'success' ? 'bg-emerald-50 text-emerald-800' : 'bg-sky-50 text-sky-900'}`} role="status">
              <p>{checkoutNotice.message}</p>
              <button type="button" className="shrink-0 rounded px-1 text-lg leading-none opacity-70 hover:opacity-100" aria-label="Dismiss" onClick={() => setCheckoutNotice(null)}>×</button>
            </div>
          )}
          {!user.emailVerified && <VerificationBanner email={user.email} />}
          {tab === 'overview' && <Overview user={user} onOpen={setTab} />}
          {tab === 'restaurants' && <RestaurantMenuPanel userKey={user.id || user.email} onOpenAddresses={() => setTab('addresses')} />}
          {tab === 'addresses' && <AddressesPanel />}
          {tab === 'orders' && <OrdersPanel key={ordersVersion} onOrderDelivered={onUserRefresh} onGetHelp={(orderId) => { setSupportOrderId(orderId); setTab('support'); }} />}
          {tab === 'support' && <CustomerSupportPanel key={supportOrderId || 'general'} initialOrderId={supportOrderId || undefined} />}
          {tab === 'notifications' && <NotificationsPanel onUnreadCountChange={setUnreadNotifications} />}
          {tab === 'favorites' && <FavoritesPanel />}
          {tab === 'payments' && <PaymentsPanel />}
          {tab === 'reviews' && <ReviewsPanel />}
          {tab === 'loyalty' && <LoyaltyPanel />}
        </section>
      </main>
    </div>
  );
}


function VerificationBanner({ email }: { email: string }) {
  const resend = useResendVerification(email);

  return (
    <div className="mb-6 rounded-2xl border border-amber-200 bg-amber-50 p-5">
      <p className="font-bold text-amber-950">Your email is not verified yet.</p>
      <p className="mt-1 text-sm text-amber-900">
        Confirm <strong>{email}</strong> to keep your customer account secure.
      </p>
      <button
        type="button"
        className="mt-3 text-sm font-bold text-brand hover:underline disabled:cursor-not-allowed disabled:opacity-60"
        disabled={resend.resending}
        onClick={resend.resend}
      >
        {resend.resending ? 'Sending…' : 'Resend verification email'}
      </button>
      {resend.notice && <p className="mt-2 text-sm text-emerald-700">{resend.notice}</p>}
      {resend.error && <p className="mt-2 text-sm text-red-700">{resend.error}</p>}
    </div>
  );
}


type OverviewOrder = { id: string; status: string; paymentStatus?: string; restaurantName: string | null; riderName?: string | null };

function Overview({ user, onOpen }: { user: CustomerUser; onOpen: (tab: CustomerTab) => void }) {
  const [activeOrders, setActiveOrders] = useState<OverviewOrder[] | null>(null);
  const [payingId, setPayingId] = useState<string | null>(null);
  const [paymentError, setPaymentError] = useState('');

  const loadActiveOrders = () =>
    api<{ orders: OverviewOrder[] }>('/orders')
      .then((response) => setActiveOrders(response.orders.filter((order) => ['PENDING', 'CONFIRMED', 'PREPARING', 'READY', 'PICKED_UP'].includes(order.status))))
      .catch(() => setActiveOrders([]));

  useEffect(() => {
    void loadActiveOrders();
    // Back from Stripe without paying can restore this page as it was; show the current orders.
    const handlePageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setPayingId(null);
      void loadActiveOrders();
    };
    window.addEventListener('pageshow', handlePageShow);
    return () => window.removeEventListener('pageshow', handlePageShow);
  }, []);

  async function finishPayment(orderId: string) {
    setPayingId(orderId);
    setPaymentError('');
    try {
      if ((await resumeCardCheckout(orderId)) === 'redirecting') return;
    } catch (requestError) {
      setPaymentError(requestError instanceof Error ? requestError.message : 'Unable to open the payment page. Try again from Orders.');
    }
    setPayingId(null);
    void loadActiveOrders();
  }

  const statusLabel: Record<string, string> = {
    PENDING: 'Waiting for the restaurant',
    CONFIRMED: 'Accepted by the restaurant',
    PREPARING: 'Being prepared',
    READY: 'Ready, waiting for a rider',
    PICKED_UP: 'On the way',
  };

  return (
    <div className="space-y-5">
      {activeOrders && activeOrders.length > 0 && (
        <section className="rounded-2xl bg-ink p-5 text-white sm:p-6" aria-label="Orders in progress">
          <p className="text-xs font-bold uppercase tracking-[.16em] text-emerald-200">In progress</p>
          {paymentError && <p className="mt-3 rounded-lg bg-red-500/20 p-3 text-sm font-semibold text-red-100" role="alert">{paymentError}</p>}
          <div className="mt-3 space-y-3">
            {activeOrders.slice(0, 3).map((order) => {
              const awaitingPayment = order.status === 'PENDING' && order.paymentStatus === 'UNPAID';
              return (
                <div key={order.id} className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="font-black">{order.restaurantName || 'Your order'}</p>
                    <p className="text-sm text-slate-300">{awaitingPayment ? 'Waiting for your card payment' : order.status === 'PICKED_UP' && order.riderName ? `${order.riderName} is on the way` : statusLabel[order.status] || order.status}</p>
                  </div>
                  {awaitingPayment ? (
                    <button type="button" className="rounded-xl bg-emerald-400 px-4 py-2 text-sm font-bold text-ink hover:bg-emerald-300 disabled:opacity-60" disabled={payingId === order.id} onClick={() => void finishPayment(order.id)}>{payingId === order.id ? 'Opening Stripe…' : 'Finish payment'}</button>
                  ) : (
                    <button type="button" className="rounded-xl bg-emerald-400 px-4 py-2 text-sm font-bold text-ink hover:bg-emerald-300" onClick={() => onOpen('orders')}>Track order</button>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}
      <div className="grid gap-5 md:grid-cols-3">
        <Card label="Loyalty points" value={String(user.loyaltyPoints)} note="1 point per RM 1 · RM2 coupon every 60" />
        <Card
          label="Email status"
          value={user.emailVerified ? 'Verified' : 'Verification needed'}
          note={user.email}
        />
        <div className="rounded-2xl bg-white p-6 shadow-sm">
          <p className="text-sm text-slate-500">Hungry?</p>
          <p className="mt-4 text-2xl font-black">Find your next meal</p>
          <button type="button" className="mt-4 rounded-xl bg-brand px-4 py-2.5 text-sm font-bold text-white hover:bg-emerald-800" onClick={() => onOpen('restaurants')}>Browse restaurants</button>
        </div>
      </div>
    </div>
  );
}


function Card({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="rounded-2xl bg-white p-6 shadow-sm">
      <p className="text-sm text-slate-500">{label}</p>
      <p className="mt-4 text-3xl font-black">{value}</p>
      <p className="mt-2 text-sm text-slate-400">{note}</p>
    </div>
  );
}
