import { useEffect, useState } from 'react';
import { api } from './api';
import { AddressesPanel, FavoritesPanel, LoyaltyPanel, OrdersPanel, PaymentsPanel, RestaurantMenuPanel, ReviewsPanel } from './account';
import { NotificationsPanel } from './notifications';
import { CustomerSupportPanel } from './support';
import { type CustomerUser, Brand } from './shared';
import { useResendVerification } from './authScreens';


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
  const [tab, setTab] = useState('overview');
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const [checkoutNotice, setCheckoutNotice] = useState('');
  const tabs = ['overview', 'restaurants', 'addresses', 'orders', 'support', 'notifications', 'favorites', 'payments', 'reviews', 'loyalty'];

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const checkout = params.get('checkout');
    const sessionId = params.get('session_id');
    const orderId = params.get('order');
    if (!checkout) return;
    window.history.replaceState({}, '', window.location.pathname);
    let active = true;
    void (async () => {
      if (checkout === 'success') {
        if (sessionId) {
          try {
            await api('/orders/stripe/sync', { method: 'POST', body: JSON.stringify({ sessionId }) });
          } catch {
            /* Webhook may already have marked the order paid. */
          }
        }
        if (active) {
          setTab('orders');
          setCheckoutNotice('Payment received. Your order is with the restaurant.');
        }
        return;
      }
      if (checkout === 'cancelled') {
        if (orderId) {
          try {
            await api(`/orders/${orderId}/cancel-unpaid`, { method: 'POST' });
          } catch {
            /* Order may already have expired. */
          }
        }
        if (active) {
          setTab('restaurants');
          setCheckoutNotice('Stripe checkout was cancelled. No payment was taken.');
        }
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    api<{ unreadCount: number }>('/notifications')
      .then((response) => setUnreadNotifications(response.unreadCount))
      .catch(() => undefined);
  }, [tab]);

  return (
    <div className="min-h-screen bg-cream text-ink">
      <header className="flex items-center justify-between border-b border-sage bg-white px-6 py-5">
        <Brand />
        <div className="flex items-center gap-2">
          {user.isAuthorityAdmin && <button type="button" className="rounded-full border border-sage px-4 py-2 text-sm font-semibold transition hover:bg-sage" onClick={() => onNavigate('/authority/riders')}>Authority workspace</button>}
          <button type="button" className="relative grid h-10 w-10 place-items-center rounded-full border border-sage text-lg text-brand transition hover:bg-sage" aria-label="Open notifications" onClick={() => setTab('notifications')}>
            ◔
            {unreadNotifications > 0 && <span className="absolute -right-1 -top-1 grid min-h-5 min-w-5 place-items-center rounded-full bg-rose-500 px-1 text-[10px] font-black text-white">{unreadNotifications > 9 ? '9+' : unreadNotifications}</span>}
          </button>
          <button type="button" className="rounded-full border border-sage px-4 py-2 text-sm font-semibold transition hover:bg-sage" onClick={onSignOut}>Sign out</button>
        </div>
      </header>
      {!user.emailVerified && <p className="mx-auto mt-4 max-w-6xl rounded-2xl bg-amber-50 px-6 py-3 text-sm text-amber-900">Verify your email before placing an order, opening a restaurant, submitting rider documents, or turning on WhatsApp. Use the link from your sign-up email.</p>}
      <main className="mx-auto flex max-w-6xl gap-8 px-6 py-10 max-md:flex-col">
        <aside className="w-56 shrink-0 max-md:w-full">
          <p className="mb-5 text-xs font-bold uppercase tracking-widest text-slate-400">My account</p>
          <div className="flex gap-1 max-md:flex-wrap md:block">
            {tabs.map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => setTab(item)}
                className={`mb-1 block rounded-xl px-4 py-3 text-left capitalize transition max-md:w-auto md:w-full ${
                  tab === item ? 'bg-brand font-semibold text-white' : 'hover:bg-sage'
                }`}
              >
                {item}
              </button>
            ))}
          </div>
        </aside>
        <section className="min-w-0 flex-1">
          <p className="text-sm text-slate-500">Welcome back</p>
          <h1 className="mb-5 text-4xl font-black">{user.fullName}</h1>
          {checkoutNotice && <p className="mb-5 rounded-xl bg-emerald-50 p-3 text-sm font-semibold text-emerald-800">{checkoutNotice}</p>}
          {!user.emailVerified && <VerificationBanner email={user.email} />}
          {tab === 'overview' && <Overview user={user} />}
          {tab === 'restaurants' && <RestaurantMenuPanel />}
          {tab === 'addresses' && <AddressesPanel />}
          {tab === 'orders' && <OrdersPanel />}
          {tab === 'support' && <CustomerSupportPanel />}
          {tab === 'notifications' && <NotificationsPanel />}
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


function Overview({ user }: { user: CustomerUser }) {
  return (
    <div className="grid gap-5 md:grid-cols-3">
      <Card label="Loyalty points" value={String(user.loyaltyPoints)} note="Available to redeem" />
      <Card
        label="Email status"
        value={user.emailVerified ? 'Verified' : 'Verification needed'}
        note={user.email}
      />
      <Card label="Member account" value="Active" note="Good food, delivered" />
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
