import { StrictMode, useEffect, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  AddressesPanel,
  FavoritesPanel,
  LoyaltyPanel,
  OrdersPanel,
  PaymentsPanel,
  RestaurantMenuPanel,
  ReviewsPanel,
} from './account';
import { AuthorityAnalyticsPanel, OwnerAnalyticsPanel } from './analytics';
import { api, ApiError, clearSession, SESSION_ENDED_EVENT, type SessionEndReason, signOut, startSession } from './api';
import { NotificationsPanel } from './notifications';
import { AuthoritySupportPanel, CustomerSupportPanel } from './support';
import './styles.css';

type ApiUser = {
  id?: string;
  fullName: string;
  email: string;
  loyaltyPoints: number;
  role?: 'CUSTOMER' | 'RESTAURANT' | 'RIDER' | 'ADMIN';
  isAuthorityAdmin?: boolean;
  emailVerified?: boolean;
  emailVerifiedAt?: string | null;
};

type CustomerUser = Omit<ApiUser, 'emailVerified'> & { emailVerified: boolean };

type AuthResponse = {
  user: ApiUser;
  // The refresh token is set as an HttpOnly cookie and never appears in the response body.
  accessToken: string;
};

type AccountRole = 'CUSTOMER' | 'RESTAURANT' | 'RIDER';

const accountRoles: Array<{ value: AccountRole; label: string; description: string }> = [
  { value: 'CUSTOMER', label: 'Customer', description: 'Order meals' },
  { value: 'RIDER', label: 'Rider', description: 'Manage deliveries' },
  { value: 'RESTAURANT', label: 'Restaurant owner', description: 'Manage your business' },
];

function readPath() {
  const path = window.location.pathname.replace(/\/+$/, '');
  return path || '/';
}

function toCustomerUser(user: ApiUser): CustomerUser {
  return { ...user, emailVerified: user.emailVerified ?? Boolean(user.emailVerifiedAt) };
}

function App() {
  const [path, setPath] = useState(readPath);
  const [user, setUser] = useState<CustomerUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [sessionNotice, setSessionNotice] = useState('');
  const isPublicRoute = ['/verify-email', '/forgot-password', '/reset-password', '/authority/login'].includes(path);

  const navigate = (nextPath: string) => {
    if (window.location.pathname !== nextPath) {
      window.history.pushState({}, '', nextPath);
    }
    setPath(readPath());
  };

  const handleLogin = (nextUser: CustomerUser) => {
    setSessionNotice('');
    setUser(nextUser);
  };

  const handleSignOut = () => {
    void signOut();
    setSessionNotice('');
    setUser(null);
  };

  useEffect(() => {
    const handlePopState = () => setPath(readPath());
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // The API client raises this when the session can no longer be renewed (the refresh
  // cookie expired or was revoked, for example by a password reset) or when the user
  // signed out in another tab.
  useEffect(() => {
    const handleSessionEnded = (event: Event) => {
      const reason = (event as CustomEvent<SessionEndReason>).detail;
      setSessionNotice(reason === 'signed-out-elsewhere'
        ? 'You signed out in another tab.'
        : 'Your session has expired. Please sign in again.');
      setUser(null);
    };
    window.addEventListener(SESSION_ENDED_EVENT, handleSessionEnded);
    return () => window.removeEventListener(SESSION_ENDED_EVENT, handleSessionEnded);
  }, []);

  useEffect(() => {
    let active = true;

    if (isPublicRoute) {
      setLoading(false);
      return () => {
        active = false;
      };
    }

    setLoading(true);
    api<{ user: ApiUser }>('/me')
      .then((response) => {
        if (active) setUser(toCustomerUser(response.user));
      })
      .catch((requestError) => {
        // No session (or it ended): show sign-in. Other failures, such as the API being
        // unreachable, also land here, and a reload restores the session once it recovers.
        if (requestError instanceof ApiError && requestError.status === 401) clearSession();
        if (active) setUser(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [isPublicRoute]);

  if (path === '/verify-email') return <VerifyEmail onContinue={() => navigate('/')} />;
  if (path === '/forgot-password') return <ForgotPassword onBack={() => navigate('/')} />;
  if (path === '/reset-password') return <ResetPassword onContinue={() => navigate('/')} />;
  if (path === '/authority/login') return <AuthorityLogin onLogin={(nextUser) => { handleLogin(nextUser); navigate('/authority/riders'); }} onBack={() => navigate('/')} />;

  if (loading) {
    return <div className="grid min-h-screen place-items-center bg-cream text-ink">Loading your account…</div>;
  }

  if (!user) {
    return path === '/authority/riders'
      ? <AuthorityLogin notice={sessionNotice} onLogin={(nextUser) => { handleLogin(nextUser); navigate('/authority/riders'); }} onBack={() => navigate('/')} />
      : <Auth notice={sessionNotice} onLogin={handleLogin} onForgotPassword={() => navigate('/forgot-password')} />;
  }

  if (path === '/authority/riders' && !user.isAuthorityAdmin) {
    return <div className="grid min-h-screen place-items-center bg-cream px-5 text-center text-ink"><div><h1 className="text-3xl font-black">Authority access required</h1><p className="mt-2 text-slate-500">Only rider-authority administrators can review verification submissions.</p><button type="button" className="mt-6 rounded-xl bg-brand px-5 py-3 font-bold text-white" onClick={() => navigate('/')}>Back to account</button></div></div>;
  }

  return path === '/authority/riders' && user.isAuthorityAdmin ? (
    <RiderAuthorityPage user={user} onNavigate={navigate} onSignOut={handleSignOut} />
  ) : user.role === 'RESTAURANT' ? (
    <RestaurantDashboard user={user} onSignOut={handleSignOut} />
  ) : user.role === 'RIDER' ? (
    <RiderDashboard user={user} onSignOut={handleSignOut} />
  ) : (
    <CustomerDashboard
      user={user}
      onNavigate={navigate}
      onUserRefresh={() => {
        api<{ user: ApiUser }>('/me')
          .then((response) => setUser(toCustomerUser(response.user)))
          .catch(() => undefined);
      }}
      onSignOut={handleSignOut}
    />
  );
}

function AuthorityLogin({ notice, onLogin, onBack }: { notice?: string; onLogin: (user: CustomerUser) => void; onBack: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      const response = await api<AuthResponse>('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password, role: 'ADMIN' }),
      });
      startSession(response.accessToken);
      onLogin(toCustomerUser(response.user));
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to sign in to the authority workspace.');
    } finally {
      setSubmitting(false);
    }
  }

  return <AuthLayout>
    <span className="inline-flex rounded-full bg-sage px-3 py-1 text-xs font-bold uppercase tracking-wider text-brand">Operations access</span>
    <h1 className="mt-5 text-3xl font-black text-ink">Authority sign in</h1>
    <p className="mt-3 text-slate-600">Sign in to review rider verification submissions and uploaded documents.</p>
    {notice && <p role="status" className="mt-5 rounded-lg bg-amber-50 p-3 text-sm font-semibold text-amber-800">{notice}</p>}
    <form className="mt-7" onSubmit={(event) => void submit(event)}>
      <label className="sr-only" htmlFor="authority-email">Authority email</label>
      <input id="authority-email" className="field" type="email" autoComplete="username" placeholder="Authority email" required value={email} onChange={(event) => setEmail(event.target.value)} />
      <label className="sr-only" htmlFor="authority-password">Password</label>
      <input id="authority-password" className="field" type="password" autoComplete="current-password" placeholder="Password" minLength={8} required value={password} onChange={(event) => setPassword(event.target.value)} />
      {error && <p className="mb-4 rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
      <button type="submit" className="w-full rounded-xl bg-brand py-3 font-bold text-white transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-60" disabled={submitting}>{submitting ? 'Signing in…' : 'Sign in to authority'}</button>
    </form>
    <button type="button" className="mt-5 w-full text-sm font-semibold text-brand hover:underline" onClick={onBack}>Back to standard sign in</button>
  </AuthLayout>;
}

function Auth({
  notice,
  onLogin,
  onForgotPassword,
}: {
  notice?: string;
  onLogin: (user: CustomerUser) => void;
  onForgotPassword: () => void;
}) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [form, setForm] = useState({ email: '', password: '', fullName: '', phone: '' });
  const [accountRole, setAccountRole] = useState<AccountRole>('CUSTOMER');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [registeredEmail, setRegisteredEmail] = useState('');
  const [verificationEmailSent, setVerificationEmailSent] = useState(true);
  const resend = useResendVerification(registeredEmail);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setSubmitting(true);

    try {
      const payload = mode === 'login'
        ? { email: form.email, password: form.password, role: accountRole }
        : { ...form, role: accountRole };
      const response = await api<AuthResponse | { message: string; verificationEmailSent?: boolean }>(`/auth/${mode}`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      if (mode === 'login') {
        const login = response as AuthResponse;
        startSession(login.accessToken);
        onLogin(toCustomerUser(login.user));
      } else {
        setVerificationEmailSent((response as { verificationEmailSent?: boolean }).verificationEmailSent !== false);
        setRegisteredEmail(form.email.trim().toLowerCase());
        setForm((current) => ({ ...current, password: '' }));
      }
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to continue.');
    } finally {
      setSubmitting(false);
    }
  }

  const selectedRole = accountRoles.find((role) => role.value === accountRole) || accountRoles[0];

  if (registeredEmail) {
    return (
      <AuthLayout>
        <span className="inline-flex rounded-full bg-sage px-3 py-1 text-xs font-bold uppercase tracking-wider text-brand">
          One last step
        </span>
        <h1 className="mt-5 text-3xl font-black text-ink">Verify your email</h1>
        <p className="mt-3 text-slate-600">
          {verificationEmailSent ? (
            <>
              We sent a verification link to <strong className="text-ink">{registeredEmail}</strong>. Open it to
              confirm your {selectedRole.label.toLowerCase()} account.
            </>
          ) : (
            <>
              Your {selectedRole.label.toLowerCase()} account is ready, but we could not send the verification email to{' '}
              <strong className="text-ink">{registeredEmail}</strong>. Use the button below to send it again.
            </>
          )}
        </p>
        <ResendStatus resend={resend} />
        <button
          type="button"
          className="mt-7 w-full rounded-xl border border-brand py-3 font-bold text-brand transition hover:bg-sage"
          onClick={() => {
            setRegisteredEmail('');
            setMode('login');
          }}
        >
          Back to sign in
        </button>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout>
      <h1 className="mt-8 text-3xl font-black text-ink">
        {mode === 'login' ? `Welcome back, ${selectedRole.label}` : `Create your ${selectedRole.label.toLowerCase()} account`}
      </h1>
      <p className="mb-7 mt-2 text-slate-500">
        {mode === 'login'
          ? `Sign in to your ${selectedRole.label.toLowerCase()} workspace.`
          : selectedRole.value === 'CUSTOMER'
            ? 'Your favourite meals, one tap away.'
            : selectedRole.value === 'RIDER'
              ? 'Stay on top of every pickup and delivery.'
              : 'Keep your menu and orders running smoothly.'}
      </p>
      {notice && mode === 'login' && <p role="status" className="mb-5 rounded-lg bg-amber-50 p-3 text-sm font-semibold text-amber-800">{notice}</p>}
      <form onSubmit={submit}>
        {mode === 'register' && (
          <>
            <label className="sr-only" htmlFor="register-name">Full name</label>
            <input
              id="register-name"
              className="field"
              autoComplete="name"
              placeholder="Full name"
              required
              value={form.fullName}
              onChange={(event) => setForm({ ...form, fullName: event.target.value })}
            />
            <label className="sr-only" htmlFor="register-phone">WhatsApp number</label>
            <input
              id="register-phone"
              className="field"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              placeholder="WhatsApp number (optional)"
              value={form.phone}
              onChange={(event) => setForm({ ...form, phone: event.target.value })}
            />
          </>
        )}
        <RoleSelector mode={mode} value={accountRole} onChange={setAccountRole} />
        <input
          className="field"
          type="email"
          autoComplete="email"
          placeholder="Email address"
          required
          value={form.email}
          onChange={(event) => setForm({ ...form, email: event.target.value })}
        />
        <input
          className="field"
          type="password"
          autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
          placeholder="Password (8+ characters)"
          minLength={8}
          required
          value={form.password}
          onChange={(event) => setForm({ ...form, password: event.target.value })}
        />
        {mode === 'login' && (
          <button
            type="button"
            className="mb-5 -mt-1 text-sm font-semibold text-brand hover:underline"
            onClick={onForgotPassword}
          >
            Forgot password?
          </button>
        )}
        {error && <p className="mb-4 rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
        <button
          className="w-full rounded-xl bg-brand py-3 font-bold text-white transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-60"
          disabled={submitting}
        >
          {submitting ? 'Please wait…' : mode === 'login' ? `Sign in as ${selectedRole.label}` : 'Create account'}
        </button>
      </form>
      <button
        type="button"
        className="mt-5 w-full text-sm font-semibold text-brand hover:underline"
        onClick={() => {
          const nextMode = mode === 'login' ? 'register' : 'login';
          setMode(nextMode);
          setError('');
        }}
      >
        {mode === 'login' ? 'New here? Create an account' : 'Already registered? Sign in'}
      </button>
      {mode === 'login' && <a href="/authority/login" className="mt-3 block text-center text-xs font-semibold text-slate-500 hover:text-brand">Authority workspace</a>}
    </AuthLayout>
  );
}

function RoleSelector({ mode, value, onChange }: { mode: 'login' | 'register'; value: AccountRole; onChange: (role: AccountRole) => void }) {
  const roles = accountRoles;
  return (
    <fieldset className="mb-5">
      <legend className="mb-2 text-sm font-bold text-slate-700">
        {mode === 'login' ? 'Sign in to your workspace' : 'I want to join as'}
      </legend>
      <div className="grid gap-2 sm:grid-cols-3">
        {roles.map((role) => {
          const selected = value === role.value;
          return (
            <button
              key={role.value}
              type="button"
              aria-pressed={selected}
              onClick={() => onChange(role.value)}
              className={`min-h-16 rounded-xl border px-3 py-2 text-left transition ${selected ? 'border-brand bg-sage text-brand shadow-sm' : 'border-slate-200 bg-white text-slate-600 hover:border-brand hover:bg-cream'}`}
            >
              <span className="block text-sm font-bold">{role.label}</span>
              <span className={`mt-0.5 block text-xs ${selected ? 'text-brand/80' : 'text-slate-400'}`}>{role.description}</span>
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

function useResendVerification(email: string) {
  const [resending, setResending] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  async function resend() {
    if (!email) return;
    setResending(true);
    setNotice('');
    setError('');

    try {
      const response = await api<{ message: string }>('/auth/resend-verification', {
        method: 'POST',
        body: JSON.stringify({ email }),
      });
      setNotice(response.message);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to resend the link.');
    } finally {
      setResending(false);
    }
  }

  return { resending, notice, error, resend };
}

function ResendStatus({ resend }: { resend: ReturnType<typeof useResendVerification> }) {
  return (
    <div className="mt-6 rounded-xl bg-cream p-4">
      <p className="text-sm text-slate-600">Can’t find the email? Check spam, or request a fresh link.</p>
      <button
        type="button"
        className="mt-3 text-sm font-bold text-brand hover:underline disabled:cursor-not-allowed disabled:opacity-60"
        disabled={resend.resending}
        onClick={resend.resend}
      >
        {resend.resending ? 'Sending…' : 'Resend verification email'}
      </button>
      {resend.notice && (
        <p className="mt-2 text-sm text-emerald-700" role="status">
          {resend.notice}
        </p>
      )}
      {resend.error && <p className="mt-2 text-sm text-red-700">{resend.error}</p>}
    </div>
  );
}

function VerifyEmail({ onContinue }: { onContinue: () => void }) {
  const token = new URLSearchParams(window.location.search).get('token') || '';
  const [status, setStatus] = useState<'checking' | 'success' | 'error'>(token ? 'checking' : 'error');
  const [message, setMessage] = useState(
    token ? 'Checking your verification link…' : 'This verification link is incomplete or invalid.',
  );

  useEffect(() => {
    let active = true;
    if (!token) return () => {
      active = false;
    };

    setStatus('checking');
    api<{ message: string }>('/auth/verify-email', {
      method: 'POST',
      body: JSON.stringify({ token }),
    })
      .then((response) => {
        if (!active) return;
        setStatus('success');
        setMessage(response.message);
      })
      .catch((requestError) => {
        if (!active) return;
        setStatus('error');
        setMessage(
          requestError instanceof Error
            ? requestError.message
            : 'We could not verify this email link. Please request another one.',
        );
      });

    return () => {
      active = false;
    };
  }, [token]);

  return (
    <PublicCard>
      <StatusBadge status={status} />
      <h1 className="mt-5 text-3xl font-black text-ink">
        {status === 'checking' ? 'Verifying email' : status === 'success' ? 'Email verified' : 'Unable to verify email'}
      </h1>
      <p className="mt-3 text-slate-600" role="status">
        {message}
      </p>
      {status !== 'checking' && (
        <button
          type="button"
          className="mt-7 w-full rounded-xl bg-brand py-3 font-bold text-white transition hover:bg-emerald-800"
          onClick={onContinue}
        >
          Continue to sign in
        </button>
      )}
    </PublicCard>
  );
}

function ForgotPassword({ onBack }: { onBack: () => void }) {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      await api<{ message: string }>('/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ email }),
      });
      setSent(true);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to request a reset link.');
    } finally {
      setSubmitting(false);
    }
  }

  if (sent) {
    return (
      <PublicCard>
        <StatusBadge status="success" />
        <h1 className="mt-5 text-3xl font-black text-ink">Check your inbox</h1>
        <p className="mt-3 text-slate-600">
          If that email belongs to an account, you’ll receive a password-reset link shortly.
        </p>
        <button
          type="button"
          className="mt-7 w-full rounded-xl bg-brand py-3 font-bold text-white transition hover:bg-emerald-800"
          onClick={onBack}
        >
          Back to sign in
        </button>
      </PublicCard>
    );
  }

  return (
    <PublicCard>
      <h1 className="mt-8 text-3xl font-black text-ink">Reset your password</h1>
      <p className="mb-7 mt-2 text-slate-500">Enter your email and we’ll send a secure reset link.</p>
      <form onSubmit={submit}>
        <input
          className="field"
          type="email"
          autoComplete="email"
          placeholder="Email address"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        {error && <p className="mb-4 rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
        <button
          className="w-full rounded-xl bg-brand py-3 font-bold text-white transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-60"
          disabled={submitting}
        >
          {submitting ? 'Sending…' : 'Send reset link'}
        </button>
      </form>
      <button type="button" className="mt-5 w-full text-sm font-semibold text-brand hover:underline" onClick={onBack}>
        Back to sign in
      </button>
    </PublicCard>
  );
}

function ResetPassword({ onContinue }: { onContinue: () => void }) {
  const token = new URLSearchParams(window.location.search).get('token') || '';
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [complete, setComplete] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');

    if (password !== confirmation) {
      setError('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      await api<{ message: string }>('/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify({ token, password }),
      });
      setComplete(true);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to reset your password.');
    } finally {
      setSubmitting(false);
    }
  }

  if (!token) {
    return (
      <PublicCard>
        <StatusBadge status="error" />
        <h1 className="mt-5 text-3xl font-black text-ink">Invalid reset link</h1>
        <p className="mt-3 text-slate-600">Request a new password-reset email and use the latest link.</p>
        <button
          type="button"
          className="mt-7 w-full rounded-xl bg-brand py-3 font-bold text-white transition hover:bg-emerald-800"
          onClick={onContinue}
        >
          Back to sign in
        </button>
      </PublicCard>
    );
  }

  if (complete) {
    return (
      <PublicCard>
        <StatusBadge status="success" />
        <h1 className="mt-5 text-3xl font-black text-ink">Password updated</h1>
        <p className="mt-3 text-slate-600">Your new password is ready to use. Please sign in again.</p>
        <button
          type="button"
          className="mt-7 w-full rounded-xl bg-brand py-3 font-bold text-white transition hover:bg-emerald-800"
          onClick={onContinue}
        >
          Sign in
        </button>
      </PublicCard>
    );
  }

  return (
    <PublicCard>
      <h1 className="mt-8 text-3xl font-black text-ink">Choose a new password</h1>
      <p className="mb-7 mt-2 text-slate-500">Use at least 8 characters and keep it unique to Mahbub.</p>
      <form onSubmit={submit}>
        <input
          className="field"
          type="password"
          autoComplete="new-password"
          placeholder="New password"
          minLength={8}
          required
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        <input
          className="field"
          type="password"
          autoComplete="new-password"
          placeholder="Confirm new password"
          minLength={8}
          required
          value={confirmation}
          onChange={(event) => setConfirmation(event.target.value)}
        />
        {error && <p className="mb-4 rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
        <button
          className="w-full rounded-xl bg-brand py-3 font-bold text-white transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-60"
          disabled={submitting}
        >
          {submitting ? 'Updating…' : 'Update password'}
        </button>
      </form>
    </PublicCard>
  );
}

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

const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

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

type DeliveryAddress = {
  label?: string;
  recipientName?: string;
  phone?: string;
  line1?: string;
  line2?: string | null;
  city?: string;
  state?: string | null;
  postalCode?: string;
  country?: string;
  latitude?: number;
  longitude?: number;
};

type RiderOrder = {
  id: string;
  status: string;
  paymentMethod?: 'CASH' | 'STRIPE';
  totalCents: number;
  deliveryAddress: DeliveryAddress | null;
  createdAt: string;
  updatedAt: string;
  restaurantName: string;
  restaurantAddress: string | null;
  // Null in the ready-for-pickup list: contact details are released after pickup.
  customerName: string | null;
  customerPhone: string | null;
  items: Array<{ itemName: string; quantity: number }>;
};

type RestaurantOrder = {
  id: string;
  status: string;
  paymentMethod?: 'CASH' | 'STRIPE';
  totalCents: number;
  subtotalCents: number;
  discountCents: number;
  couponCode: string | null;
  deliveryAddress: DeliveryAddress | null;
  createdAt: string;
  updatedAt: string;
  customerName: string;
  customerPhone: string | null;
  items: Array<{ itemName: string; quantity: number; lineTotalCents: number }>;
};

function formatMoney(cents: number) {
  return new Intl.NumberFormat('ms-MY', { style: 'currency', currency: 'MYR' }).format(cents / 100);
}

function formatDeliveryAddress(address: DeliveryAddress | null) {
  if (!address) return 'Delivery address not provided';
  return [address.line1, address.line2, address.city, address.state, address.postalCode, address.country]
    .filter(Boolean)
    .join(', ');
}

function paymentMethodLabel(value?: 'CASH' | 'STRIPE') {
  return value === 'STRIPE' ? 'Stripe' : 'Cash on delivery';
}

type RiderVehicle = {
  id: string;
  vehicleType: 'SCOOTER' | 'MOTORCYCLE';
  plateNumber: string | null;
  make: string | null;
  model: string | null;
  colour: string | null;
  capacityKg: number | null;
  isActive: boolean;
  updatedAt: string;
};

type RiderProfile = {
  userId: string;
  verificationStatus: 'DRAFT' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
  availabilityStatus: 'OFFLINE' | 'ONLINE' | 'ON_DELIVERY';
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  currentLatitude: number | null;
  currentLongitude: number | null;
  currentLocationAccuracyMeters: number | null;
  currentLocationAt: string | null;
  verificationSubmittedAt: string | null;
  verifiedAt: string | null;
  verificationNote: string | null;
  activeVehicle: RiderVehicle | null;
};

type RiderDocument = {
  id: string;
  documentType: 'NATIONAL_ID' | 'DRIVING_LICENSE' | 'VEHICLE_REGISTRATION' | 'INSURANCE';
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  expiresAt: string | null;
  reviewNote: string | null;
  createdAt: string;
};

type RiderEarnings = {
  todayGrossCents: number;
  weekGrossCents: number;
  pendingCents: number;
  todayTripCount: number;
};

type RiderTrip = { date: string; tripCount: number; grossCents: number };
type RiderEarningRow = {
  id: string;
  orderId: string;
  baseCents: number;
  variableCents: number;
  grossCents: number;
  payoutStatus: 'PENDING' | 'APPROVED' | 'PAID' | 'VOID';
  earnedAt: string;
  restaurantName: string | null;
};

type RiderDashboardData = {
  profile: RiderProfile;
  activeOrders: RiderOrder[];
  availableOrders: RiderOrder[];
  availabilityReason: string | null;
  earnings: RiderEarnings;
  trips: RiderTrip[];
  documents: RiderDocument[];
  recentEarnings?: RiderEarningRow[];
  earningPolicy: { baseCents: number; percentage: number };
};

type RiderVehicleForm = {
  vehicleType: RiderVehicle['vehicleType'];
  plateNumber: string;
  make: string;
  model: string;
  colour: string;
  capacityKg: string;
};

const emptyRiderVehicleForm: RiderVehicleForm = {
  vehicleType: 'MOTORCYCLE', plateNumber: '', make: '', model: '', colour: '', capacityKg: '',
};

function riderVerificationPrerequisiteError(profile: RiderProfile | null | undefined) {
  const missing: string[] = [];
  const vehicle = profile?.activeVehicle;

  if (!vehicle) {
    missing.push('an active delivery vehicle');
  } else {
    if (vehicle.vehicleType !== 'SCOOTER' && vehicle.vehicleType !== 'MOTORCYCLE') missing.push('a scooter or motorcycle');
    if (!vehicle.plateNumber?.trim()) missing.push('vehicle registration number');
    if (!vehicle.make?.trim()) missing.push('vehicle make');
    if (!vehicle.model?.trim()) missing.push('vehicle model');
    if (!vehicle.colour?.trim()) missing.push('vehicle colour');
    if (!Number.isFinite(Number(vehicle.capacityKg)) || Number(vehicle.capacityKg) <= 0) missing.push('vehicle carrying capacity');
  }

  if (!profile?.emergencyContactName?.trim()) missing.push('emergency contact name');
  if (!profile?.emergencyContactPhone?.trim()) missing.push('emergency contact phone');

  return missing.length
    ? `Complete the following before rider verification can be submitted or approved: ${missing.join(', ')}.`
    : undefined;
}

function fileToDataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Unable to read the selected image.'));
    reader.onerror = () => reject(new Error('Unable to read the selected image.'));
    reader.readAsDataURL(file);
  });
}

function riderStatusStyle(status: string) {
  if (status === 'APPROVED' || status === 'ONLINE' || status === 'PAID') return 'bg-emerald-100 text-emerald-800';
  if (status === 'PENDING' || status === 'ON_DELIVERY' || status === 'APPROVED') return 'bg-amber-100 text-amber-800';
  if (status === 'REJECTED' || status === 'SUSPENDED' || status === 'OFFLINE' || status === 'VOID') return 'bg-red-100 text-red-800';
  return 'bg-slate-100 text-slate-700';
}

function riderStatusLabel(status: string) {
  return status.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (letter: string) => letter.toUpperCase());
}

type AdminRiderDocument = {
  id: string;
  documentType: RiderDocument['documentType'];
  documentUrl: string;
  status: RiderDocument['status'];
  reviewNote: string | null;
};

type AdminRider = {
  id: string;
  fullName: string;
  email: string;
  phone: string | null;
  verificationStatus: RiderProfile['verificationStatus'];
  availabilityStatus: RiderProfile['availabilityStatus'];
  verificationSubmittedAt: string | null;
  verificationNote: string | null;
  documents: AdminRiderDocument[];
  activeVehicle: Pick<RiderVehicle, 'vehicleType' | 'plateNumber' | 'make' | 'model'> | null;
};

type RiderPayoutStatus = 'PENDING' | 'APPROVED' | 'PAID' | 'VOID';

type AuthorityRiderPayoutPolicy = {
  baseCents: number;
  percentage: number;
  updatedAt: string | null;
};

type AuthorityRiderPayoutSummary = {
  pendingCents: number;
  approvedCents: number;
  paidCents: number;
  voidCents: number;
  pendingCount: number;
  approvedCount: number;
  paidCount: number;
  voidCount: number;
};

type AuthorityRiderPayout = {
  id: string;
  riderUserId: string;
  riderName: string;
  riderEmail: string | null;
  orderId: string;
  restaurantName: string | null;
  baseCents: number;
  variableCents: number;
  grossCents: number;
  payoutStatus: RiderPayoutStatus;
  earnedAt: string;
  approvedAt: string | null;
  paidAt: string | null;
  payoutReference: string | null;
  payoutNote: string | null;
};

type AuthorityRiderPayoutData = {
  policy: AuthorityRiderPayoutPolicy;
  summary: AuthorityRiderPayoutSummary;
  payouts: AuthorityRiderPayout[];
};

function AuthorityDocumentCard({
  document,
  disabled,
  deleting,
  onDelete,
  onPreview,
}: {
  document: AdminRiderDocument;
  disabled: boolean;
  deleting: boolean;
  onDelete: () => void;
  onPreview: () => void;
}) {
  const [previewFailed, setPreviewFailed] = useState(false);
  const label = riderStatusLabel(document.documentType);

  useEffect(() => {
    setPreviewFailed(false);
  }, [document.documentUrl]);

  return <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
    <button type="button" className="group block w-full text-left" onClick={onPreview} aria-label={`Review ${label}`}>
      <div className="relative grid h-36 place-items-center bg-slate-100 p-2">
        {previewFailed
          ? <div className="px-4 text-center text-xs font-medium text-slate-500">Document preview is unavailable. Try uploading a new image.</div>
          : <img className="h-full w-full object-contain" src={document.documentUrl} alt={`${label} document`} onError={() => setPreviewFailed(true)} />}
        {!previewFailed && <span className="absolute inset-0 grid place-items-center bg-ink/0 text-xs font-bold text-white transition group-hover:bg-ink/55 group-focus-visible:bg-ink/55">View full document</span>}
      </div>
      <div className="space-y-1.5 p-3">
        <p className="text-xs font-black text-ink">{label}</p>
        <span className={`inline-flex rounded-full px-2 py-1 text-[10px] font-bold ${riderStatusStyle(document.status)}`}>{riderStatusLabel(document.status)}</span>
      </div>
    </button>
    <button type="button" disabled={disabled} className="w-full border-t border-red-100 px-3 py-2.5 text-xs font-bold text-red-700 hover:bg-red-50 disabled:opacity-60" onClick={onDelete}>{deleting ? 'Deleting…' : 'Delete evidence'}</button>
  </div>;
}

type AuthorityTab = 'analytics' | 'verification' | 'payouts' | 'support';

const AUTHORITY_TABS: Array<{ id: AuthorityTab; label: string }> = [
  { id: 'analytics', label: 'Analytics' },
  { id: 'verification', label: 'Rider verification' },
  { id: 'payouts', label: 'Rider payouts' },
  { id: 'support', label: 'Support desk' },
];

function RiderAuthorityPage({ user, onNavigate, onSignOut }: { user: CustomerUser; onNavigate: (path: string) => void; onSignOut: () => void }) {
  const [activeTab, setActiveTab] = useState<AuthorityTab>('analytics');
  const tabRefs = useRef<Record<AuthorityTab, HTMLButtonElement | null>>({
    analytics: null,
    verification: null,
    payouts: null,
    support: null,
  });
  const [riders, setRiders] = useState<AdminRider[] | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState('');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [preview, setPreview] = useState<{ riderName: string; document: AdminRiderDocument } | null>(null);

  function handleTabKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, current: AuthorityTab) {
    const idx = AUTHORITY_TABS.findIndex((tab) => tab.id === current);
    let nextIdx = idx;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % AUTHORITY_TABS.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + AUTHORITY_TABS.length) % AUTHORITY_TABS.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = AUTHORITY_TABS.length - 1;
    else return;
    event.preventDefault();
    const nextTab = AUTHORITY_TABS[nextIdx].id;
    const target = tabRefs.current[nextTab];
    target?.focus();
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  async function load() {
    const response = await api<{ riders: AdminRider[] }>('/admin/riders');
    setRiders(response.riders);
  }

  useEffect(() => {
    load().catch((requestError) => setError(requestError instanceof Error ? requestError.message : 'Unable to load rider verification queue.'));
  }, []);

  async function refreshQueue() {
    setIsRefreshing(true);
    setError('');
    try {
      await load();
      setNotice('Rider verification queue refreshed.');
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to refresh rider verification queue.');
    } finally {
      setIsRefreshing(false);
    }
  }

  async function review(rider: AdminRider, status: 'APPROVED' | 'REJECTED' | 'SUSPENDED') {
    setBusyId(`${rider.id}-${status}`);
    setError('');
    try {
      await api(`/admin/riders/${rider.id}/verification`, {
        method: 'PATCH',
        body: JSON.stringify({ status, note: status === 'APPROVED' ? 'Rider verified by operations.' : 'Please review the verification requirements and submit clear supporting documents.' }),
      });
      await load();
      setNotice(`${rider.fullName} is now ${riderStatusLabel(status)}.`);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to update rider verification.');
    } finally {
      setBusyId('');
    }
  }

  async function removeDocument(rider: AdminRider, document: AdminRiderDocument) {
    if (!window.confirm(`Delete the ${riderStatusLabel(document.documentType).toLowerCase()} for ${rider.fullName}? This will require the rider to submit verification again.`)) return;
    setBusyId(`${rider.id}-${document.id}-delete`);
    setError('');
    setNotice('');
    try {
      await api(`/admin/riders/${rider.id}/documents/${document.id}`, { method: 'DELETE' });
      await load();
      setNotice(`Document removed. ${rider.fullName} must submit verification again.`);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to remove the verification document.');
    } finally {
      setBusyId('');
    }
  }

  async function cancelVerification(rider: AdminRider) {
    if (!window.confirm(`Cancel ${rider.fullName}'s verification submission and clear all uploaded documents?`)) return;
    setBusyId(`${rider.id}-cancel`);
    setError('');
    setNotice('');
    try {
      await api(`/admin/riders/${rider.id}/verification/cancel`, {
        method: 'POST',
        body: JSON.stringify({ note: 'Verification submission cancelled by rider authority.' }),
      });
      await load();
      setNotice(`Verification cancelled. ${rider.fullName} must submit new documents.`);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to cancel the verification submission.');
    } finally {
      setBusyId('');
    }
  }

  const pendingRiderCount = (riders || []).filter((rider) => rider.verificationStatus === 'PENDING').length;

  return <div className="min-h-screen bg-[#f6f7f4] text-ink">
    <header className="border-b border-slate-200 bg-white"><div className="mx-auto flex max-w-7xl items-center justify-between px-5 py-4 sm:px-8"><Brand /><div className="flex items-center gap-3"><button type="button" className="rounded-full border border-sage px-4 py-2 text-sm font-semibold hover:bg-sage" onClick={() => onNavigate('/')}>Customer workspace</button><button type="button" className="rounded-full bg-sage px-4 py-2 text-sm font-bold text-brand" onClick={() => onNavigate('/authority/riders')}>Operations authority</button><span className="hidden text-sm text-slate-500 sm:block">{user.fullName}</span><button type="button" className="rounded-full border border-sage px-4 py-2 text-sm font-semibold hover:bg-sage" onClick={onSignOut}>Sign out</button></div></div></header>
    <div className="mx-auto max-w-7xl px-5 pt-6 sm:px-8">
      <div
        role="tablist"
        aria-label="Authority workspace sections"
        className="workspace-tablist w-full gap-1 rounded-2xl bg-white p-1.5 shadow-sm ring-1 ring-slate-200 sm:w-fit"
      >
        {AUTHORITY_TABS.map((tab) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              ref={(node) => { tabRefs.current[tab.id] = node; }}
              id={`authority-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              onKeyDown={(event) => handleTabKeyDown(event, tab.id)}
              onClick={() => setActiveTab(tab.id)}
              className={`workspace-tab inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-bold transition ${
                selected ? 'bg-brand text-white shadow-sm' : 'text-slate-600 hover:text-ink'
              }`}
            >
              <span>{tab.label}</span>
              {tab.id === 'verification' && pendingRiderCount > 0 && (
                <span className={`rounded-full px-2 py-0.5 text-[11px] font-black tabular-nums ${selected ? 'bg-white/20 text-white' : 'bg-amber-100 text-amber-800'}`}>
                  {pendingRiderCount}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>

    {activeTab === 'analytics' && (
      <main role="tabpanel" aria-labelledby="authority-tab-analytics" className="mx-auto max-w-7xl px-5 py-6 sm:px-8 sm:py-8">
        <AuthorityAnalyticsPanel />
      </main>
    )}

    {activeTab === 'verification' && (
      <main role="tabpanel" aria-labelledby="authority-tab-verification" className="mx-auto max-w-7xl px-5 py-6 sm:px-8 sm:py-8">
        <div className="flex flex-wrap items-end justify-between gap-4"><div><p className="text-sm font-bold uppercase tracking-[.18em] text-brand">Operations control</p><h1 className="mt-2 text-3xl font-black tracking-tight sm:text-4xl">Rider verification queue</h1><p className="mt-2 max-w-2xl text-slate-500">Approve verified riders before they can switch online. The queue includes vehicle information and the submitted document evidence.</p></div><button type="button" disabled={isRefreshing || Boolean(busyId)} className="rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-bold text-ink shadow-sm hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60" onClick={() => void refreshQueue()}>{isRefreshing ? 'Refreshing…' : 'Refresh queue'}</button></div>{error && <p className="mt-5 rounded-2xl bg-red-50 p-4 text-sm text-red-700">{error}</p>}{notice && <p className="mt-5 rounded-2xl bg-emerald-50 p-4 text-sm text-emerald-800">{notice}</p>}
        {!riders ? <p className="mt-8 text-slate-500">Loading verification queue…</p> : riders.length === 0 ? <p className="mt-8 rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-slate-500">No rider accounts have been registered.</p> : <div className="mt-8 grid gap-5 xl:grid-cols-2">{riders.map((rider) => <article key={rider.id} className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-slate-200"><div className="flex flex-wrap items-start justify-between gap-3"><div><h2 className="text-xl font-black">{rider.fullName}</h2><p className="mt-1 text-sm text-slate-500">{rider.email}{rider.phone ? ` · ${rider.phone}` : ''}</p></div><span className={`rounded-full px-3 py-1 text-xs font-black ${riderStatusStyle(rider.verificationStatus)}`}>{riderStatusLabel(rider.verificationStatus)}</span></div><div className="mt-4 rounded-xl bg-slate-50 p-4 text-sm"><p><span className="font-bold">Vehicle:</span> {rider.activeVehicle ? `${riderStatusLabel(rider.activeVehicle.vehicleType)}${rider.activeVehicle.plateNumber ? ` · ${rider.activeVehicle.plateNumber}` : ''}${rider.activeVehicle.make ? ` · ${rider.activeVehicle.make} ${rider.activeVehicle.model || ''}` : ''}` : 'No active vehicle'}</p><p className="mt-1"><span className="font-bold">Availability:</span> {riderStatusLabel(rider.availabilityStatus)}</p>{rider.verificationSubmittedAt && <p className="mt-1"><span className="font-bold">Submitted:</span> {new Date(rider.verificationSubmittedAt).toLocaleString('en-MY')}</p>}</div><section className="mt-5" aria-label={`${rider.fullName} verification documents`}><div className="mb-3 flex items-center justify-between gap-3"><h3 className="text-sm font-black text-ink">Submitted documents</h3><span className="text-xs text-slate-500">Select a document to review it in full.</span></div><div className="grid grid-cols-1 gap-3 sm:grid-cols-2">{rider.documents.length === 0 ? <p className="col-span-full rounded-xl border border-dashed border-slate-300 bg-slate-50 p-4 text-sm text-slate-500">No documents submitted.</p> : rider.documents.map((document) => <AuthorityDocumentCard key={document.id} document={document} disabled={Boolean(busyId)} deleting={busyId === `${rider.id}-${document.id}-delete`} onPreview={() => setPreview({ riderName: rider.fullName, document })} onDelete={() => void removeDocument(rider, document)} />)}</div></section><div className="mt-5 flex flex-wrap gap-3"><button type="button" disabled={Boolean(busyId)} className="rounded-xl bg-brand px-4 py-3 text-sm font-bold text-white disabled:opacity-60" onClick={() => void review(rider, 'APPROVED')}>{busyId === `${rider.id}-APPROVED` ? 'Approving…' : 'Approve rider'}</button><button type="button" disabled={Boolean(busyId)} className="rounded-xl border border-red-200 px-4 py-3 text-sm font-bold text-red-700 hover:bg-red-50 disabled:opacity-60" onClick={() => void review(rider, 'REJECTED')}>{busyId === `${rider.id}-REJECTED` ? 'Rejecting…' : 'Reject'}</button><button type="button" disabled={Boolean(busyId)} className="rounded-xl border border-slate-300 px-4 py-3 text-sm font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-60" onClick={() => void review(rider, 'SUSPENDED')}>{busyId === `${rider.id}-SUSPENDED` ? 'Suspending…' : 'Suspend'}</button><button type="button" disabled={Boolean(busyId)} className="rounded-xl border border-amber-200 px-4 py-3 text-sm font-bold text-amber-800 hover:bg-amber-50 disabled:opacity-60" onClick={() => void cancelVerification(rider)}>{busyId === `${rider.id}-cancel` ? 'Cancelling…' : 'Cancel submission'}</button></div></article>)}</div>}
      </main>
    )}

    {activeTab === 'payouts' && (
      <div role="tabpanel" aria-labelledby="authority-tab-payouts">
        <AuthorityRiderPayoutPanel />
      </div>
    )}

    {activeTab === 'support' && (
      <div role="tabpanel" aria-labelledby="authority-tab-support">
        <AuthoritySupportPanel />
      </div>
    )}

    {preview && <Modal title={riderStatusLabel(preview.document.documentType)} eyebrow="Rider authority · Evidence review" wide onClose={() => setPreview(null)}><div className="space-y-5"><div className="overflow-hidden rounded-2xl border border-slate-200 bg-slate-100 p-3"><img className="mx-auto max-h-[65vh] w-full object-contain" src={preview.document.documentUrl} alt={`${riderStatusLabel(preview.document.documentType)} uploaded by ${preview.riderName}`} /></div><div className="grid gap-3 rounded-2xl bg-slate-50 p-4 text-sm sm:grid-cols-2"><p><span className="font-bold">Rider:</span> {preview.riderName}</p><p><span className="font-bold">Document status:</span> {riderStatusLabel(preview.document.status)}</p>{preview.document.reviewNote && <p className="sm:col-span-2"><span className="font-bold">Review note:</span> {preview.document.reviewNote}</p>}</div><div className="flex justify-end"><button type="button" className="rounded-xl bg-ink px-4 py-3 text-sm font-bold text-white" onClick={() => setPreview(null)}>Close document</button></div></div></Modal>}
  </div>;
}

function AuthorityRiderPayoutPanel() {
  const [data, setData] = useState<AuthorityRiderPayoutData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState('');
  const [statusFilter, setStatusFilter] = useState<RiderPayoutStatus | 'ALL'>('PENDING');
  const [policyForm, setPolicyForm] = useState({ baseFeeRm: '', percentage: '' });
  const [settlement, setSettlement] = useState<{ payout: AuthorityRiderPayout; status: Exclude<RiderPayoutStatus, 'PENDING'> } | null>(null);
  const [settlementReference, setSettlementReference] = useState('');
  const [settlementNote, setSettlementNote] = useState('');

  function updatePolicyForm(policy: AuthorityRiderPayoutPolicy) {
    setPolicyForm({
      baseFeeRm: (policy.baseCents / 100).toFixed(2),
      percentage: String(policy.percentage),
    });
  }

  async function load(successMessage?: string) {
    setLoading(true);
    setError('');
    try {
      const response = await api<AuthorityRiderPayoutData>('/admin/rider-payouts');
      setData(response);
      updatePolicyForm(response.policy);
      if (successMessage) setNotice(successMessage);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to load rider payout records.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function savePolicy(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const baseFeeRm = Number(policyForm.baseFeeRm);
    const percentage = Number(policyForm.percentage);
    const baseCents = Math.round(baseFeeRm * 100);

    if (!Number.isFinite(baseFeeRm) || baseFeeRm < 0 || baseFeeRm > 10_000) {
      setError('Enter a base fee from RM0.00 to RM10,000.00.');
      return;
    }
    if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
      setError('Enter an order-total share between 0% and 100%.');
      return;
    }

    setBusyId('policy');
    setError('');
    setNotice('');
    try {
      const response = await api<{ policy: AuthorityRiderPayoutPolicy }>('/admin/rider-payout-policy', {
        method: 'PUT',
        body: JSON.stringify({ baseCents, percentage }),
      });
      setData((current) => current ? { ...current, policy: response.policy } : current);
      updatePolicyForm(response.policy);
      setNotice('Future delivery earnings policy saved. Existing payout records were not changed.');
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to save the rider earnings policy.');
    } finally {
      setBusyId('');
    }
  }

  function openSettlement(payout: AuthorityRiderPayout, status: Exclude<RiderPayoutStatus, 'PENDING'>) {
    setSettlement({ payout, status });
    setSettlementReference(payout.payoutReference || '');
    setSettlementNote(payout.payoutNote || '');
  }

  async function updateSettlement(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settlement) return;

    const { payout, status } = settlement;
    const reference = settlementReference.trim();
    const note = settlementNote.trim();
    const busyKey = `payout-${payout.id}-${status}`;
    setBusyId(busyKey);
    setError('');
    setNotice('');

    try {
      await api(`/admin/rider-payouts/${payout.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status,
          ...(reference ? { reference } : {}),
          ...(note ? { note } : {}),
        }),
      });
      setSettlement(null);
      setNotice(`${payout.riderName}'s settlement is now ${riderStatusLabel(status).toLowerCase()}.`);
      await load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to update this settlement record.');
    } finally {
      setBusyId('');
    }
  }

  const payouts = (data?.payouts || []).filter((payout) => statusFilter === 'ALL' || payout.payoutStatus === statusFilter);
  const summary = data?.summary;
  const statusCounts = [
    { status: 'PENDING' as const, label: 'Pending', count: summary?.pendingCount || 0 },
    { status: 'APPROVED' as const, label: 'Approved', count: summary?.approvedCount || 0 },
    { status: 'PAID' as const, label: 'Paid', count: summary?.paidCount || 0 },
    { status: 'VOID' as const, label: 'Voided', count: summary?.voidCount || 0 },
  ];

  const dateLabel = (value: string | null) => {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.valueOf()) ? null : date.toLocaleString('en-MY', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  };

  const actionDescription = settlement?.status === 'APPROVED'
    ? 'Approve this settlement for payment.'
    : settlement?.status === 'PAID'
      ? 'Record that this approved settlement has been paid.'
      : 'Void this settlement record. This does not reverse the delivered order.';

  return <section className="mx-auto max-w-7xl px-5 py-6 sm:px-8 sm:py-8" aria-labelledby="rider-payouts-heading">
    <div>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-sm font-bold uppercase tracking-[.18em] text-brand">Settlement control</p>
          <h2 id="rider-payouts-heading" className="mt-2 text-3xl font-black tracking-tight">Rider payouts</h2>
          <p className="mt-2 max-w-3xl text-slate-500">Set the earnings policy for future completed deliveries, then approve and record rider settlements. These controls manage internal payout records only; they do not transfer money.</p>
        </div>
        <button type="button" disabled={loading || Boolean(busyId)} className="rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-bold text-ink shadow-sm hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60" onClick={() => void load('Rider payout records refreshed.')}>{loading ? 'Refreshing…' : 'Refresh payouts'}</button>
      </div>

      {error && <p className="mt-5 rounded-2xl bg-red-50 p-4 text-sm text-red-700">{error}</p>}
      {notice && <p className="mt-5 rounded-2xl bg-emerald-50 p-4 text-sm text-emerald-800">{notice}</p>}

      {loading && !data ? <p className="mt-8 text-slate-500">Loading payout records…</p> : <>
        <div className="mt-8 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <StatusMetric label="Pending review" value={formatMoney(summary?.pendingCents || 0)} style="bg-amber-100 text-amber-800" detail={`${summary?.pendingCount || 0} settlement${summary?.pendingCount === 1 ? '' : 's'} awaiting approval`} />
          <StatusMetric label="Approved" value={formatMoney(summary?.approvedCents || 0)} style="bg-sky-100 text-sky-800" detail={`${summary?.approvedCount || 0} settlement${summary?.approvedCount === 1 ? '' : 's'} ready to record`} />
          <StatusMetric label="Paid" value={formatMoney(summary?.paidCents || 0)} style="bg-emerald-100 text-emerald-800" detail={`${summary?.paidCount || 0} recorded payout${summary?.paidCount === 1 ? '' : 's'}`} />
          <StatusMetric label="Voided" value={formatMoney(summary?.voidCents || 0)} style="bg-red-100 text-red-800" detail={`${summary?.voidCount || 0} excluded settlement${summary?.voidCount === 1 ? '' : 's'}`} />
        </div>

        <div className="mt-6 grid gap-6 xl:grid-cols-[minmax(290px,0.8fr)_minmax(0,2fr)]">
          <form className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-slate-200" onSubmit={(event) => void savePolicy(event)}>
            <p className="text-sm font-bold uppercase tracking-[.15em] text-brand">Future delivery earnings</p>
            <h3 className="mt-1 text-xl font-black">Payout configuration</h3>
            <p className="mt-2 text-sm leading-6 text-slate-500">Each new completed delivery earns the rider a base fee plus a percentage of the order total.</p>
            <div className="mt-5 space-y-4">
              <label className="block text-sm font-bold text-slate-700">Base fee per completed delivery
                <div className="relative mt-1"><span className="absolute left-4 top-3 text-sm text-slate-500">RM</span><input required className="field !mb-0 !pl-12" type="number" min="0" max="10000" step="0.01" inputMode="decimal" value={policyForm.baseFeeRm} onChange={(event) => setPolicyForm({ ...policyForm, baseFeeRm: event.target.value })} /></div>
              </label>
              <label className="block text-sm font-bold text-slate-700">Order-total share
                <div className="relative mt-1"><input required className="field !mb-0 !pr-12" type="number" min="0" max="100" step="0.01" inputMode="decimal" value={policyForm.percentage} onChange={(event) => setPolicyForm({ ...policyForm, percentage: event.target.value })} /><span className="absolute right-4 top-3 text-sm text-slate-500">%</span></div>
              </label>
            </div>
            <p className="mt-5 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm leading-5 text-amber-900">Changes apply only to deliveries completed after saving. Existing earnings and settlement records stay unchanged.</p>
            {data?.policy.updatedAt && <p className="mt-3 text-xs text-slate-400">Last updated {dateLabel(data.policy.updatedAt)}</p>}
            <button type="submit" disabled={Boolean(busyId)} className="mt-5 w-full rounded-xl bg-brand px-4 py-3 text-sm font-bold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-60">{busyId === 'policy' ? 'Saving policy…' : 'Save future-delivery policy'}</button>
          </form>

          <div className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div><p className="text-sm font-bold uppercase tracking-[.15em] text-brand">Settlement ledger</p><h3 className="mt-1 text-xl font-black">Completed delivery earnings</h3><p className="mt-2 text-sm text-slate-500">Review each payout record before marking it as paid.</p></div>
              <label className="text-sm font-bold text-slate-700">Status
                <select className="field mt-1 !mb-0 min-w-36 bg-white" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as RiderPayoutStatus | 'ALL')}>
                  <option value="ALL">All records</option>
                  {statusCounts.map(({ status, label, count }) => <option key={status} value={status}>{label} ({count})</option>)}
                </select>
              </label>
            </div>

            <div className="mt-5 space-y-3">
              {payouts.length === 0 ? <p className="rounded-2xl border border-dashed border-slate-300 bg-slate-50 p-6 text-sm text-slate-500">No {statusFilter === 'ALL' ? '' : riderStatusLabel(statusFilter).toLowerCase() + ' '}payout records to show yet.</p> : payouts.map((payout) => <article key={payout.id} className="rounded-2xl border border-slate-200 p-4 sm:p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div><p className="font-black text-ink">{payout.riderName}</p><p className="mt-1 text-xs text-slate-500">{payout.riderEmail || 'Rider account'} · Order {payout.orderId.slice(0, 8).toUpperCase()}</p></div>
                  <div className="text-right"><p className="font-black text-brand">{formatMoney(payout.grossCents)}</p><span className={`mt-1 inline-block rounded-full px-2.5 py-1 text-[11px] font-black ${riderStatusStyle(payout.payoutStatus)}`}>{riderStatusLabel(payout.payoutStatus)}</span></div>
                </div>
                <div className="mt-4 grid gap-3 rounded-xl bg-slate-50 p-3 text-sm sm:grid-cols-3">
                  <p><span className="block text-xs font-bold uppercase tracking-wide text-slate-400">Restaurant</span><span className="mt-1 block font-semibold text-slate-700">{payout.restaurantName || 'Restaurant order'}</span></p>
                  <p><span className="block text-xs font-bold uppercase tracking-wide text-slate-400">Earnings formula</span><span className="mt-1 block font-semibold text-slate-700">{formatMoney(payout.baseCents)} + {formatMoney(payout.variableCents)}</span></p>
                  <p><span className="block text-xs font-bold uppercase tracking-wide text-slate-400">Earned</span><span className="mt-1 block font-semibold text-slate-700">{dateLabel(payout.earnedAt) || 'Date unavailable'}</span></p>
                </div>
                {(payout.payoutReference || payout.payoutNote || payout.paidAt || payout.approvedAt) && <div className="mt-3 space-y-1 text-xs text-slate-500">{payout.approvedAt && <p><span className="font-bold text-slate-700">Approved:</span> {dateLabel(payout.approvedAt)}</p>}{payout.paidAt && <p><span className="font-bold text-slate-700">Recorded paid:</span> {dateLabel(payout.paidAt)}</p>}{payout.payoutReference && <p><span className="font-bold text-slate-700">Reference:</span> {payout.payoutReference}</p>}{payout.payoutNote && <p><span className="font-bold text-slate-700">Note:</span> {payout.payoutNote}</p>}</div>}
                {(payout.payoutStatus === 'PENDING' || payout.payoutStatus === 'APPROVED') && <div className="mt-4 flex flex-wrap gap-2"><button type="button" disabled={Boolean(busyId)} className="rounded-xl bg-brand px-3 py-2.5 text-sm font-bold text-white hover:bg-emerald-800 disabled:opacity-60" onClick={() => openSettlement(payout, payout.payoutStatus === 'PENDING' ? 'APPROVED' : 'PAID')}>{payout.payoutStatus === 'PENDING' ? 'Approve settlement' : 'Mark as paid'}</button><button type="button" disabled={Boolean(busyId)} className="rounded-xl border border-red-200 px-3 py-2.5 text-sm font-bold text-red-700 hover:bg-red-50 disabled:opacity-60" onClick={() => openSettlement(payout, 'VOID')}>Void record</button></div>}
              </article>)}
            </div>
          </div>
        </div>
      </>}
    </div>

    {settlement && <Modal title={settlement.status === 'APPROVED' ? 'Approve settlement' : settlement.status === 'PAID' ? 'Record payout as paid' : 'Void settlement record'} eyebrow="Rider payout · Settlement record" onClose={() => setSettlement(null)}>
      <form className="space-y-5" onSubmit={(event) => void updateSettlement(event)}>
        <div className="rounded-2xl bg-slate-50 p-4 text-sm text-slate-700"><p className="font-black">{settlement.payout.riderName} · {formatMoney(settlement.payout.grossCents)}</p><p className="mt-1">Order {settlement.payout.orderId.slice(0, 8).toUpperCase()} · {settlement.payout.restaurantName || 'Restaurant order'}</p></div>
        <p className="text-sm leading-6 text-slate-600">{actionDescription} No money is transferred by this action.</p>
        <label className="block text-sm font-bold text-slate-700">Settlement reference <span className="font-normal text-slate-400">(optional)</span><input className="field mt-1 !mb-0" maxLength={120} value={settlementReference} placeholder="e.g. bank batch or cash receipt reference" onChange={(event) => setSettlementReference(event.target.value)} /></label>
        <label className="block text-sm font-bold text-slate-700">Internal note <span className="font-normal text-slate-400">(optional)</span><textarea className="field mt-1 min-h-24 !mb-0 resize-y" maxLength={500} value={settlementNote} placeholder="Optional settlement context" onChange={(event) => setSettlementNote(event.target.value)} /></label>
        <div className="flex flex-col-reverse gap-3 border-t border-slate-100 pt-5 sm:flex-row sm:justify-end"><button type="button" className="rounded-xl px-5 py-3 text-sm font-bold text-slate-600 hover:bg-slate-100" onClick={() => setSettlement(null)}>Cancel</button><button type="submit" disabled={Boolean(busyId)} className={`rounded-xl px-5 py-3 text-sm font-bold text-white disabled:cursor-not-allowed disabled:opacity-60 ${settlement.status === 'VOID' ? 'bg-red-700 hover:bg-red-800' : 'bg-brand hover:bg-emerald-800'}`}>{busyId ? 'Saving…' : settlement.status === 'APPROVED' ? 'Approve settlement' : settlement.status === 'PAID' ? 'Record as paid' : 'Void record'}</button></div>
      </form>
    </Modal>}
  </section>;
}

function RiderDashboard({ user, onSignOut }: { user: CustomerUser; onSignOut: () => void }) {
  const [dashboard, setDashboard] = useState<RiderDashboardData | null>(null);
  const [tab, setTab] = useState<'DISPATCH' | 'ONBOARDING' | 'EARNINGS'>('DISPATCH');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState('');
  const [deliveryOrder, setDeliveryOrder] = useState<RiderOrder | null>(null);
  const [deliveryFile, setDeliveryFile] = useState<File | null>(null);
  const [recipientName, setRecipientName] = useState('');
  const [deliveryNote, setDeliveryNote] = useState('');
  const [verificationType, setVerificationType] = useState<RiderDocument['documentType']>('NATIONAL_ID');
  const [verificationFile, setVerificationFile] = useState<File | null>(null);
  const [profileForm, setProfileForm] = useState({ emergencyContactName: '', emergencyContactPhone: '' });
  const [vehicleForm, setVehicleForm] = useState<RiderVehicleForm>(emptyRiderVehicleForm);

  async function loadDashboard(updateForms = false) {
    const response = await api<RiderDashboardData>('/rider/dashboard');
    setDashboard(response);
    if (updateForms) {
      setProfileForm({
        emergencyContactName: response.profile.emergencyContactName || '',
        emergencyContactPhone: response.profile.emergencyContactPhone || '',
      });
      const vehicle = response.profile.activeVehicle;
      setVehicleForm(vehicle ? {
        vehicleType: vehicle.vehicleType,
        plateNumber: vehicle.plateNumber || '',
        make: vehicle.make || '',
        model: vehicle.model || '',
        colour: vehicle.colour || '',
        capacityKg: vehicle.capacityKg ? String(vehicle.capacityKg) : '',
      } : emptyRiderVehicleForm);
    }
  }

  useEffect(() => {
    loadDashboard(true).catch((requestError) => setError(requestError instanceof Error ? requestError.message : 'Unable to load the rider workspace.'));
  }, []);

  async function act(path: string, successMessage: string, body?: unknown, method = 'POST') {
    setError('');
    setNotice('');
    setBusyId(path);
    try {
      await api(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
      await loadDashboard();
      setNotice(successMessage);
      return true;
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to update this order.');
      return false;
    } finally {
      setBusyId('');
    }
  }

  async function updateLocation(successMessage = 'Current location updated.') {
    if (!navigator.geolocation) throw new Error('Location is not supported by this browser.');
    const position = await new Promise<GeolocationPosition>((resolve, reject) => {
      navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 12_000, maximumAge: 30_000 });
    });
    const { coords } = position;
    return act('/rider/location', successMessage, {
      latitude: coords.latitude,
      longitude: coords.longitude,
      accuracyMeters: Number.isFinite(coords.accuracy) ? coords.accuracy : null,
      headingDegrees: Number.isFinite(coords.heading) ? coords.heading : null,
      speedMps: Number.isFinite(coords.speed) ? coords.speed : null,
    });
  }

  async function setAvailability(nextStatus: 'ONLINE' | 'OFFLINE') {
    setError('');
    if (nextStatus === 'ONLINE') {
      try {
        const locationUpdated = await updateLocation('Location updated. You are now available for dispatch.');
        if (!locationUpdated) return;
      } catch (locationError) {
        setError(locationError instanceof Error ? `${locationError.message} Allow location access, then try going online again.` : 'Allow location access before going online.');
        return;
      }
    }
    await act('/rider/availability', nextStatus === 'ONLINE' ? 'You are online and can receive ready orders.' : 'You are offline.', { status: nextStatus }, 'PATCH');
  }

  async function saveVehicle(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const payload = {
      vehicleType: vehicleForm.vehicleType,
      plateNumber: vehicleForm.plateNumber.trim() || null,
      make: vehicleForm.make.trim(),
      model: vehicleForm.model.trim(),
      colour: vehicleForm.colour.trim(),
      capacityKg: Number(vehicleForm.capacityKg),
      isActive: true,
    };
    const path = dashboard?.profile.activeVehicle ? `/rider/vehicles/${dashboard.profile.activeVehicle.id}` : '/rider/vehicles';
    await act(path, 'Vehicle details saved. Complete your safety contact, then submit verification.', payload, dashboard?.profile.activeVehicle ? 'PUT' : 'POST');
  }

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await act('/rider/profile', 'Emergency contact updated.', {
      emergencyContactName: profileForm.emergencyContactName.trim(),
      emergencyContactPhone: profileForm.emergencyContactPhone.trim(),
    }, 'PUT');
  }

  async function submitVerification(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const prerequisiteError = riderVerificationPrerequisiteError(dashboard?.profile);
    if (prerequisiteError) {
      setError(prerequisiteError);
      return;
    }
    if (!verificationFile) {
      setError('Select an image of the verification document first.');
      return;
    }
    setBusyId('verification');
    setError('');
    try {
      const documentUrl = await fileToDataUrl(verificationFile);
      await api('/rider/verification/submit', {
        method: 'POST',
        body: JSON.stringify({ documents: [{ documentType: verificationType, documentUrl }] }),
      });
      await loadDashboard();
      setVerificationFile(null);
      setNotice('Verification document submitted. An operations administrator will review it before you can go online.');
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to submit verification.');
    } finally {
      setBusyId('');
    }
  }

  async function removeVerificationDocument(document: RiderDocument) {
    if (!window.confirm(`Remove the ${riderStatusLabel(document.documentType).toLowerCase()}? You will need to submit rider verification again.`)) return;
    await act(`/rider/verification/documents/${document.id}`, 'Document removed. Submit verification again for approval.', undefined, 'DELETE');
  }

  async function cancelVerification() {
    if (!window.confirm('Cancel verification and clear all uploaded documents? You will need to submit them again.')) return;
    await act('/rider/verification/cancel', 'Verification cancelled. Submit new documents for approval.', {}, 'POST');
  }

  async function submitDelivery(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!deliveryOrder || !deliveryFile) {
      setError('A delivery photo is required before an order can be completed.');
      return;
    }
    setBusyId(`deliver-${deliveryOrder.id}`);
    setError('');
    try {
      const proofImageUrl = await fileToDataUrl(deliveryFile);
      let location: Record<string, number | null> | undefined;
      if (navigator.geolocation) {
        try {
          const position = await new Promise<GeolocationPosition>((resolve, reject) => {
            navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 12_000, maximumAge: 30_000 });
          });
          location = {
            latitude: position.coords.latitude,
            longitude: position.coords.longitude,
            accuracyMeters: Number.isFinite(position.coords.accuracy) ? position.coords.accuracy : null,
            headingDegrees: Number.isFinite(position.coords.heading) ? position.coords.heading : null,
            speedMps: Number.isFinite(position.coords.speed) ? position.coords.speed : null,
          };
        } catch {
          // A proof photo remains valid when a device cannot provide a fresh GPS fix.
        }
      }
      await api(`/rider/orders/${deliveryOrder.id}/deliver`, {
        method: 'POST',
        body: JSON.stringify({ proofImageUrl, recipientName: recipientName || undefined, note: deliveryNote || undefined, location }),
      });
      await loadDashboard();
      setDeliveryOrder(null);
      setDeliveryFile(null);
      setRecipientName('');
      setDeliveryNote('');
      setNotice(`Order ${deliveryOrder.id.slice(0, 8).toUpperCase()} delivered. Your earnings have been added as pending payout.`);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to complete this delivery.');
    } finally {
      setBusyId('');
    }
  }

  async function openRoute(order: RiderOrder) {
    setError('');
    setBusyId(`route-${order.id}`);
    try {
      const route = await api<{ routeUrl: string }>(`/rider/orders/${order.id}/route`);
      window.open(route.routeUrl, '_blank', 'noopener,noreferrer');
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to prepare the route.');
    } finally {
      setBusyId('');
    }
  }

  const profile = dashboard?.profile;
  const hasActiveDelivery = Boolean(dashboard?.activeOrders.length);
  const verificationPrerequisiteError = riderVerificationPrerequisiteError(profile);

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
        <p className="text-sm font-bold uppercase tracking-[.18em] text-brand">Rider workspace</p>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-3xl font-black tracking-tight sm:text-4xl">Delivery operations</h1>
            <p className="mt-2 max-w-2xl text-slate-500">Manage verification, availability, live location, proof-backed deliveries, and your earnings in one controlled workspace.</p>
          </div>
          {profile && <button
            type="button"
            disabled={Boolean(busyId) || profile.availabilityStatus === 'ON_DELIVERY'}
            className={`rounded-xl px-5 py-3 text-sm font-black text-white transition disabled:cursor-not-allowed disabled:opacity-60 ${profile.availabilityStatus === 'ONLINE' ? 'bg-slate-800 hover:bg-slate-900' : 'bg-brand hover:bg-emerald-800'}`}
            onClick={() => void setAvailability(profile.availabilityStatus === 'ONLINE' ? 'OFFLINE' : 'ONLINE')}
          >
            {profile.availabilityStatus === 'ON_DELIVERY' ? 'Delivery in progress' : profile.availabilityStatus === 'ONLINE' ? 'Go offline' : 'Go online'}
          </button>}
        </div>
        {error && <p className="mt-5 rounded-2xl bg-red-50 p-4 text-sm font-medium text-red-700">{error}</p>}
        {notice && <p className="mt-5 rounded-2xl bg-emerald-50 p-4 text-sm font-medium text-emerald-800">{notice}</p>}

        {!dashboard ? <p className="mt-8 text-slate-500">Loading rider operations…</p> : <>
          <section className="mt-8 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <StatusMetric label="Verification" value={riderStatusLabel(profile!.verificationStatus)} style={riderStatusStyle(profile!.verificationStatus)} detail={profile!.verificationNote || 'Approval is required before dispatch.'} />
            <StatusMetric label="Availability" value={riderStatusLabel(profile!.availabilityStatus)} style={riderStatusStyle(profile!.availabilityStatus)} detail={profile!.currentLocationAt ? `Location updated ${new Date(profile!.currentLocationAt).toLocaleTimeString('en-MY', { hour: 'numeric', minute: '2-digit' })}` : 'Location has not been shared yet.'} />
            <StatusMetric label="Today’s earnings" value={formatMoney(dashboard.earnings.todayGrossCents)} style="bg-brand/10 text-brand" detail={`${dashboard.earnings.todayTripCount} completed trip${dashboard.earnings.todayTripCount === 1 ? '' : 's'}`} />
            <StatusMetric label="Pending payout" value={formatMoney(dashboard.earnings.pendingCents)} style="bg-amber-100 text-amber-800" detail={`Base ${formatMoney(dashboard.earningPolicy.baseCents)} + ${dashboard.earningPolicy.percentage}% per completed order`} />
          </section>

          <nav className="mt-8 flex flex-wrap gap-2 border-b border-slate-200 pb-4" aria-label="Rider workspace sections">
            {([
              ['DISPATCH', 'Dispatch'],
              ['ONBOARDING', 'Profile & verification'],
              ['EARNINGS', 'Earnings & trips'],
            ] as const).map(([value, label]) => <button
              key={value}
              type="button"
              onClick={() => setTab(value)}
              className={`rounded-full px-4 py-2 text-sm font-bold transition ${tab === value ? 'bg-ink text-white' : 'bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50'}`}
            >{label}</button>)}
          </nav>

          {tab === 'DISPATCH' && <>
            {dashboard.availabilityReason && <div className="mt-6 rounded-2xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900">
              <p className="font-black">Dispatch is currently paused</p>
              <p className="mt-1">{dashboard.availabilityReason}</p>
              {profile!.verificationStatus !== 'APPROVED' && <button type="button" className="mt-3 font-bold underline" onClick={() => setTab('ONBOARDING')}>Open verification</button>}
            </div>}
            <div className="mt-8 flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-xl font-black">Assigned orders</h2>
              <button type="button" className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-bold hover:bg-slate-50" disabled={Boolean(busyId)} onClick={() => void updateLocation().catch((requestError) => setError(requestError instanceof Error ? requestError.message : 'Unable to update location.'))}>Update current location</button>
            </div>
            {dashboard.activeOrders.length === 0 ? <p className="mt-4 rounded-2xl border border-dashed border-slate-300 bg-white px-5 py-8 text-slate-500">No delivery is in progress. When you are approved and online, ready orders will appear below.</p> : dashboard.activeOrders.map((order) => (
              <RiderOrderCard
                key={order.id}
                order={order}
                actionLabel={busyId === `deliver-${order.id}` ? 'Completing delivery…' : 'Record delivery proof'}
                actionDisabled={Boolean(busyId)}
                onAction={() => { setDeliveryOrder(order); setRecipientName(order.deliveryAddress?.recipientName || ''); }}
                routeLabel={busyId === `route-${order.id}` ? 'Preparing route…' : 'Open optimized route'}
                onRoute={() => void openRoute(order)}
              />
            ))}

            <section className="mt-10">
              <h2 className="text-xl font-black">Ready for pickup</h2>
              <p className="mt-1 text-sm text-slate-500">Only approved riders with an active vehicle and online status can claim orders.</p>
              {dashboard.availableOrders.length === 0 ? <p className="mt-4 rounded-2xl border border-dashed border-slate-300 bg-white px-5 py-8 text-slate-500">No ready orders are available right now.</p> : dashboard.availableOrders.map((order) => (
                <RiderOrderCard
                  key={order.id}
                  order={order}
                  actionLabel={busyId.includes(order.id) ? 'Accepting…' : hasActiveDelivery ? 'Finish current delivery first' : 'Accept and pick up'}
                  actionDisabled={Boolean(busyId) || hasActiveDelivery}
                  onAction={() => void act(`/rider/orders/${order.id}/pickup`, `Order ${order.id.slice(0, 8).toUpperCase()} is assigned to you.`, undefined, 'POST')}
                />
              ))}
            </section>
          </>}

          {tab === 'ONBOARDING' && <section className="mt-8 grid gap-6 xl:grid-cols-2">
            <article className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div><p className="text-sm font-bold uppercase tracking-[.15em] text-brand">Verification</p><h2 className="mt-1 text-xl font-black">Rider approval</h2></div>
                <span className={`rounded-full px-3 py-1 text-xs font-black ${riderStatusStyle(profile!.verificationStatus)}`}>{riderStatusLabel(profile!.verificationStatus)}</span>
              </div>
              <p className="mt-3 text-sm leading-6 text-slate-600">Save a complete active vehicle and emergency contact before uploading your supporting document. Operations reviews each submission before dispatch access is enabled.</p>
              {profile!.verificationNote && <p className="mt-4 rounded-xl bg-slate-100 p-3 text-sm text-slate-700"><span className="font-bold">Operations note:</span> {profile!.verificationNote}</p>}
              {verificationPrerequisiteError && <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"><p className="font-bold">Complete your application profile</p><p className="mt-1 leading-6">{verificationPrerequisiteError}</p></div>}
              <div className="mt-5 space-y-2">
                {dashboard.documents.length === 0 ? <p className="text-sm text-slate-500">No documents submitted yet.</p> : dashboard.documents.map((document) => <div key={document.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 px-4 py-3 text-sm"><div><span className="font-semibold">{riderStatusLabel(document.documentType)}</span><span className={`ml-3 rounded-full px-2.5 py-1 text-xs font-bold ${riderStatusStyle(document.status)}`}>{riderStatusLabel(document.status)}</span></div><button type="button" disabled={Boolean(busyId)} className="text-xs font-bold text-red-700 hover:underline disabled:opacity-60" onClick={() => void removeVerificationDocument(document)}>Remove</button></div>)}
              </div>
              <form className="mt-5 space-y-3 border-t border-slate-100 pt-5" onSubmit={(event) => void submitVerification(event)}>
                <label className="block text-sm font-bold text-slate-700">Document type<select className="field mt-1 w-full" value={verificationType} onChange={(event) => setVerificationType(event.target.value as RiderDocument['documentType'])}><option value="NATIONAL_ID">National ID</option><option value="DRIVING_LICENSE">Driving licence</option><option value="VEHICLE_REGISTRATION">Vehicle registration</option><option value="INSURANCE">Insurance</option></select></label>
                <label className="block text-sm font-bold text-slate-700">Document image<input required accept="image/png,image/jpeg,image/webp" type="file" className="mt-1 block w-full text-sm text-slate-600" onChange={(event) => setVerificationFile(event.target.files?.[0] || null)} /></label>
                <button type="submit" disabled={busyId === 'verification' || Boolean(verificationPrerequisiteError)} className="rounded-xl bg-ink px-4 py-3 text-sm font-bold text-white disabled:cursor-not-allowed disabled:opacity-60">{busyId === 'verification' ? 'Submitting…' : verificationPrerequisiteError ? 'Complete required details first' : 'Submit for review'}</button>
              </form>
              {dashboard.documents.length > 0 && <button type="button" disabled={Boolean(busyId)} className="mt-4 text-sm font-bold text-red-700 hover:underline disabled:opacity-60" onClick={() => void cancelVerification()}>Cancel submission and clear uploaded documents</button>}
            </article>

            <div className="space-y-6">
              <form className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-slate-200" onSubmit={(event) => void saveVehicle(event)}>
                <p className="text-sm font-bold uppercase tracking-[.15em] text-brand">Vehicle information</p>
                <h2 className="mt-1 text-xl font-black">Active delivery vehicle</h2>
                <p className="mt-2 text-sm leading-6 text-slate-500"><span className="font-bold text-red-700">*</span> All vehicle details are required for rider verification. Only scooters and motorcycles are supported.</p>
                <div className="mt-5 grid gap-3 sm:grid-cols-2">
                  <label className="text-sm font-bold text-slate-700">Vehicle type <span className="text-red-700">*</span><select required className="field mt-1 w-full" value={vehicleForm.vehicleType} onChange={(event) => setVehicleForm({ ...vehicleForm, vehicleType: event.target.value as RiderVehicle['vehicleType'] })}><option value="SCOOTER">Scooter</option><option value="MOTORCYCLE">Motorcycle</option></select></label>
                  <label className="text-sm font-bold text-slate-700">Vehicle registration number <span className="text-red-700">*</span><input required minLength={2} maxLength={20} autoComplete="off" placeholder="e.g. WXY 1234" className="field mt-1 w-full" value={vehicleForm.plateNumber} onChange={(event) => setVehicleForm({ ...vehicleForm, plateNumber: event.target.value.toUpperCase() })} /></label>
                  <label className="text-sm font-bold text-slate-700">Make <span className="text-red-700">*</span><input required minLength={1} maxLength={60} autoComplete="off" placeholder="e.g. Honda" className="field mt-1 w-full" value={vehicleForm.make} onChange={(event) => setVehicleForm({ ...vehicleForm, make: event.target.value })} /></label>
                  <label className="text-sm font-bold text-slate-700">Model <span className="text-red-700">*</span><input required minLength={1} maxLength={60} autoComplete="off" placeholder="e.g. Wave 125i" className="field mt-1 w-full" value={vehicleForm.model} onChange={(event) => setVehicleForm({ ...vehicleForm, model: event.target.value })} /></label>
                  <label className="text-sm font-bold text-slate-700">Colour <span className="text-red-700">*</span><input required minLength={1} maxLength={40} autoComplete="off" placeholder="e.g. Black" className="field mt-1 w-full" value={vehicleForm.colour} onChange={(event) => setVehicleForm({ ...vehicleForm, colour: event.target.value })} /></label>
                  <label className="text-sm font-bold text-slate-700">Carrying capacity (kg) <span className="text-red-700">*</span><input required min="0.1" max="5000" step="0.1" type="number" inputMode="decimal" placeholder="e.g. 20" className="field mt-1 w-full" value={vehicleForm.capacityKg} onChange={(event) => setVehicleForm({ ...vehicleForm, capacityKg: event.target.value })} /></label>
                </div>
                <button type="submit" disabled={Boolean(busyId)} className="mt-5 rounded-xl bg-brand px-4 py-3 text-sm font-bold text-white disabled:opacity-60">Save active vehicle</button>
              </form>

              <form className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-slate-200" onSubmit={(event) => void saveProfile(event)}>
                <p className="text-sm font-bold uppercase tracking-[.15em] text-brand">Safety contact</p>
                <h2 className="mt-1 text-xl font-black">Emergency contact</h2>
                <p className="mt-2 text-sm leading-6 text-slate-500">Provide a contact we can reach in an emergency. Both fields are required for rider verification.</p>
                <div className="mt-5 grid gap-3 sm:grid-cols-2"><label className="text-sm font-bold text-slate-700">Full name <span className="text-red-700">*</span><input required minLength={2} maxLength={100} autoComplete="name" placeholder="Emergency contact name" className="field mt-1 w-full" value={profileForm.emergencyContactName} onChange={(event) => setProfileForm({ ...profileForm, emergencyContactName: event.target.value })} /></label><label className="text-sm font-bold text-slate-700">Phone number <span className="text-red-700">*</span><input required minLength={5} maxLength={30} type="tel" inputMode="tel" autoComplete="tel" placeholder="e.g. +60 12-345 6789" className="field mt-1 w-full" value={profileForm.emergencyContactPhone} onChange={(event) => setProfileForm({ ...profileForm, emergencyContactPhone: event.target.value })} /></label></div>
                <button type="submit" disabled={Boolean(busyId)} className="mt-5 rounded-xl border border-sage px-4 py-3 text-sm font-bold text-ink hover:bg-sage disabled:opacity-60">Save emergency contact</button>
              </form>
            </div>
          </section>}

          {tab === 'EARNINGS' && <section className="mt-8 space-y-6">
            <div className="grid gap-4 md:grid-cols-3"><StatusMetric label="This week" value={formatMoney(dashboard.earnings.weekGrossCents)} style="bg-brand/10 text-brand" detail="Completed delivery earnings" /><StatusMetric label="Pending payout" value={formatMoney(dashboard.earnings.pendingCents)} style="bg-amber-100 text-amber-800" detail="Awaiting settlement" /><StatusMetric label="Daily trips" value={String(dashboard.earnings.todayTripCount)} style="bg-sky-100 text-sky-800" detail="Completed today" /></div>
            <div className="grid gap-6 xl:grid-cols-2">
              <article className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-slate-200"><p className="text-sm font-bold uppercase tracking-[.15em] text-brand">Earnings ledger</p><h2 className="mt-1 text-xl font-black">Recent completed deliveries</h2><div className="mt-5 space-y-3">{(dashboard.recentEarnings || []).length === 0 ? <p className="text-sm text-slate-500">Completed deliveries will appear here with their payout status.</p> : (dashboard.recentEarnings || []).map((earning) => <div key={earning.id} className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 p-4"><div><p className="font-bold">{earning.restaurantName || 'Restaurant order'}</p><p className="mt-1 text-xs text-slate-500">Order {earning.orderId.slice(0, 8).toUpperCase()} · {new Date(earning.earnedAt).toLocaleDateString('en-MY', { day: 'numeric', month: 'short' })}</p></div><div className="text-right"><p className="font-black text-brand">{formatMoney(earning.grossCents)}</p><span className={`mt-1 inline-block rounded-full px-2 py-1 text-[11px] font-black ${riderStatusStyle(earning.payoutStatus)}`}>{riderStatusLabel(earning.payoutStatus)}</span></div></div>)}</div></article>
              <article className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-slate-200"><p className="text-sm font-bold uppercase tracking-[.15em] text-brand">Daily trips</p><h2 className="mt-1 text-xl font-black">Last seven days</h2><div className="mt-5 space-y-3">{dashboard.trips.length === 0 ? <p className="text-sm text-slate-500">Your daily trip history will appear after the first delivery.</p> : dashboard.trips.map((trip) => <div key={trip.date} className="flex items-center justify-between rounded-xl border border-slate-200 p-4"><div><p className="font-bold">{new Date(`${trip.date}T00:00:00`).toLocaleDateString('en-MY', { weekday: 'short', day: 'numeric', month: 'short' })}</p><p className="mt-1 text-xs text-slate-500">{trip.tripCount} completed trip{trip.tripCount === 1 ? '' : 's'}</p></div><p className="font-black text-brand">{formatMoney(trip.grossCents)}</p></div>)}</div></article>
            </div>
          </section>}
        </>}
      </main>
      {deliveryOrder && <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/50 p-4"><form className="max-h-[90vh] w-full max-w-lg overflow-auto rounded-3xl bg-white p-6 shadow-2xl" onSubmit={(event) => void submitDelivery(event)}><div className="flex items-start justify-between gap-4"><div><p className="text-sm font-bold uppercase tracking-[.15em] text-brand">Delivery proof</p><h2 className="mt-1 text-2xl font-black">Complete order</h2><p className="mt-2 text-sm text-slate-500">Order {deliveryOrder.id.slice(0, 8).toUpperCase()} cannot be completed without a delivery photo.</p></div><button type="button" className="text-2xl text-slate-500" onClick={() => setDeliveryOrder(null)} aria-label="Close">×</button></div><div className="mt-5 space-y-4"><label className="block text-sm font-bold text-slate-700">Delivery photo *<input required accept="image/png,image/jpeg,image/webp" type="file" className="mt-1 block w-full text-sm text-slate-600" onChange={(event) => setDeliveryFile(event.target.files?.[0] || null)} /></label><label className="block text-sm font-bold text-slate-700">Received by<input className="field mt-1 w-full" value={recipientName} onChange={(event) => setRecipientName(event.target.value)} placeholder="Customer or recipient name" /></label><label className="block text-sm font-bold text-slate-700">Delivery note (optional)<textarea className="field mt-1 min-h-24 w-full" value={deliveryNote} onChange={(event) => setDeliveryNote(event.target.value)} placeholder="Safe-drop detail, handover note, or exception" /></label></div><div className="mt-6 flex justify-end gap-3"><button type="button" className="rounded-xl px-4 py-3 text-sm font-bold text-slate-600" onClick={() => setDeliveryOrder(null)}>Cancel</button><button type="submit" disabled={busyId === `deliver-${deliveryOrder.id}`} className="rounded-xl bg-brand px-4 py-3 text-sm font-bold text-white disabled:opacity-60">{busyId === `deliver-${deliveryOrder.id}` ? 'Recording…' : 'Record proof & complete'}</button></div></form></div>}
    </div>
  );
}

function StatusMetric({ label, value, detail, style }: { label: string; value: string; detail: string; style: string }) {
  return <article className="rounded-2xl bg-white p-5 shadow-sm ring-1 ring-slate-200"><p className="text-xs font-bold uppercase tracking-[.14em] text-slate-500">{label}</p><p className={`mt-3 inline-block rounded-full px-3 py-1.5 text-base font-black ${style}`}>{value}</p><p className="mt-3 text-xs leading-5 text-slate-500">{detail}</p></article>;
}

function RiderOrderCard({
  order,
  actionLabel,
  actionDisabled,
  onAction,
  routeLabel,
  onRoute,
}: {
  order: RiderOrder;
  actionLabel: string;
  actionDisabled: boolean;
  onAction: () => void;
  routeLabel?: string;
  onRoute?: () => void;
}) {
  return (
    <article className="mt-4 rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">{order.restaurantName}</p>
          <h3 className="mt-1 text-lg font-black">Order {order.id.slice(0, 8).toUpperCase()}</h3>
          <p className="mt-1 text-sm text-slate-500">{order.restaurantAddress || 'Restaurant address not published'}</p>
        </div>
        <p className="text-lg font-black text-brand">{formatMoney(order.totalCents)}</p>
      </div>
      <p className="mt-2 text-sm font-semibold text-slate-600">Payment: {paymentMethodLabel(order.paymentMethod)}</p>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        {order.customerName
          ? <p className="text-sm text-slate-600"><span className="font-bold text-ink">Customer.</span> {order.customerName}{order.customerPhone ? ` · ${order.customerPhone}` : ''}</p>
          : <p className="text-sm text-slate-500">Customer details appear after you accept the pickup.</p>}
        <p className="text-sm text-slate-600"><span className="font-bold text-ink">{order.customerName ? 'Deliver to.' : 'Delivery area.'}</span> {order.deliveryAddress?.recipientName ? `${order.deliveryAddress.recipientName} · ` : ''}{formatDeliveryAddress(order.deliveryAddress)}</p>
      </div>
      <ul className="mt-4 space-y-1 text-sm text-slate-600">
        {(order.items || []).map((item, index) => (
          <li key={`${order.id}-${item.itemName}-${index}`}>{item.quantity} × {item.itemName}</li>
        ))}
      </ul>
      <div className="mt-5 grid gap-3 sm:grid-cols-2">
        {onRoute && <button type="button" className="rounded-xl border border-sage bg-sage/20 px-4 py-3 font-bold text-ink transition hover:bg-sage" onClick={onRoute}>{routeLabel}</button>}
        <button
          type="button"
          className={`${onRoute ? '' : 'sm:col-span-2'} rounded-xl bg-brand px-4 py-3 font-bold text-white transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50`}
          disabled={actionDisabled}
          onClick={onAction}
        >
          {actionLabel}
        </button>
      </div>
    </article>
  );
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

const ownerOrderActions: Record<string, Array<{ action: 'ACCEPT' | 'REJECT' | 'PREPARE' | 'READY'; label: string }>> = {
  PENDING: [
    { action: 'ACCEPT', label: 'Accept order' },
    { action: 'REJECT', label: 'Reject' },
  ],
  CONFIRMED: [{ action: 'PREPARE', label: 'Start preparing' }],
  PREPARING: [{ action: 'READY', label: 'Mark ready for pickup' }],
};

function formatOrderDate(value: string) {
  return new Date(value).toLocaleString('en-MY', {
    day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

function RestaurantOrders({ restaurantId }: { restaurantId: string }) {
  const [orders, setOrders] = useState<RestaurantOrder[] | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState('');

  async function loadOrders() {
    const response = await api<{ orders: RestaurantOrder[] }>(ownerPath('/owner/orders', restaurantId));
    setOrders(response.orders);
  }

  useEffect(() => {
    let active = true;
    loadOrders().catch((requestError) => active && setError(requestError instanceof Error ? requestError.message : 'Unable to load orders.'));
    const interval = window.setInterval(() => {
      loadOrders().catch(() => undefined);
    }, 15_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [restaurantId]);

  async function updateOrder(order: RestaurantOrder, action: 'ACCEPT' | 'REJECT' | 'PREPARE' | 'READY') {
    setError('');
    setNotice('');
    setBusyId(`${order.id}:${action}`);
    try {
      await api(ownerPath(`/owner/orders/${order.id}`, restaurantId), {
        method: 'PATCH',
        body: JSON.stringify({ action }),
      });
      await loadOrders();
      setNotice(action === 'REJECT' ? 'Order rejected.' : 'Order status updated.');
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to update this order.');
    } finally {
      setBusyId('');
    }
  }

  const pendingCount = orders?.filter((order) => order.status === 'PENDING').length || 0;
  const activeCount = orders?.filter((order) => ['CONFIRMED', 'PREPARING'].includes(order.status)).length || 0;
  const readyCount = orders?.filter((order) => order.status === 'READY').length || 0;

  return (
    <div>
      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <OrderStat label="Pending" value={String(pendingCount)} note="Needs your decision" tone="amber" />
        <OrderStat label="In kitchen" value={String(activeCount)} note="Accepted or preparing" tone="blue" />
        <OrderStat label="Ready for pickup" value={String(readyCount)} note="Waiting for a rider" tone="green" />
      </div>
      <div className="mb-6 flex flex-col justify-between gap-4 rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200 sm:flex-row sm:items-center sm:p-6">
        <div>
          <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Kitchen queue</p>
          <h2 className="mt-1 text-xl font-black">Orders for this restaurant</h2>
          <p className="mt-1 text-sm text-slate-500">New orders refresh automatically every 15 seconds.</p>
        </div>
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
      {error && <p className="mb-5 rounded-2xl bg-red-50 p-4 text-sm font-medium text-red-700">{error}</p>}
      {notice && <p className="mb-5 rounded-2xl bg-emerald-50 p-4 text-sm font-medium text-emerald-800">{notice}</p>}
      {!orders ? <p className="text-slate-500">Loading orders…</p> : orders.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-slate-300 bg-white px-5 py-10 text-center text-slate-500">No orders for this restaurant yet. New customer orders will appear here.</p>
      ) : (
        <div className="grid gap-4">
          {orders.map((order) => <RestaurantOrderCard key={order.id} order={order} busyId={busyId} onAction={updateOrder} />)}
        </div>
      )}
    </div>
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
  onAction,
}: {
  order: RestaurantOrder;
  busyId: string;
  onAction: (order: RestaurantOrder, action: 'ACCEPT' | 'REJECT' | 'PREPARE' | 'READY') => void;
}) {
  const actions = ownerOrderActions[order.status] || [];
  return (
    <article className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Order {order.id.slice(0, 8).toUpperCase()}</p>
          <p className="mt-1 text-sm text-slate-500">{formatOrderDate(order.createdAt)}</p>
        </div>
        <div className="flex items-center gap-3">
          <span className={`rounded-full px-3 py-1 text-xs font-bold uppercase tracking-wider ${ownerOrderStatusStyles[order.status] || 'bg-slate-100 text-slate-700'}`}>{order.status.replace('_', ' ')}</span>
          <span className="text-lg font-black text-brand">{formatMoney(order.totalCents)}</span>
        </div>
      </div>
      <p className="mt-2 text-sm font-semibold text-slate-600">Payment: {paymentMethodLabel(order.paymentMethod)}</p>
      <div className="mt-5 grid gap-4 border-t border-slate-100 pt-5 sm:grid-cols-2">
        <p className="text-sm text-slate-600"><span className="font-bold text-ink">Customer.</span> {order.customerName}{order.customerPhone ? ` · ${order.customerPhone}` : ''}</p>
        <p className="text-sm text-slate-600"><span className="font-bold text-ink">Deliver to.</span> {order.deliveryAddress?.recipientName ? `${order.deliveryAddress.recipientName} · ` : ''}{formatDeliveryAddress(order.deliveryAddress)}</p>
      </div>
      <ul className="mt-4 space-y-1 text-sm text-slate-600">
        {order.items.map((item, index) => <li key={`${order.id}-${item.itemName}-${index}`} className="flex justify-between gap-4"><span>{item.quantity} × {item.itemName}</span><span className="font-semibold text-ink">{formatMoney(item.lineTotalCents)}</span></li>)}
      </ul>
      {actions.length > 0 && <div className="mt-5 flex flex-col gap-3 sm:flex-row">
        {actions.map(({ action, label }) => {
          const actionBusy = busyId === `${order.id}:${action}`;
          return <button
            key={action}
            type="button"
            className={`rounded-xl px-4 py-3 font-bold transition disabled:cursor-not-allowed disabled:opacity-50 ${action === 'REJECT' ? 'border border-red-200 text-red-700 hover:bg-red-50' : 'bg-brand text-white hover:bg-emerald-800'}`}
            disabled={Boolean(busyId)}
            onClick={() => onAction(order, action)}
          >
            {actionBusy ? 'Updating…' : label}
          </button>;
        })}
      </div>}
    </article>
  );
}

function RestaurantDashboard({ user, onSignOut }: { user: CustomerUser; onSignOut: () => void }) {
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
  const [workspace, setWorkspace] = useState<'profile' | 'menu' | 'orders' | 'analytics'>('profile');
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

  async function claimRestaurant(id: string) {
    setSwitching(true); setError('');
    try {
      const response = await api<{ restaurant: RestaurantProfile }>(`/owner/restaurant/${id}/claim`, { method: 'POST' });
      await loadRestaurants(response.restaurant.id);
      setNotice(`You are now managing ${response.restaurant.name}.`);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to claim this restaurant.');
    } finally { setSwitching(false); }
  }

  function updateHour(day: string, key: keyof BusinessDay, value: string | boolean) {
    setForm((current) => ({
      ...current,
      businessHours: { ...current.businessHours, [day]: { ...current.businessHours[day], [key]: value } },
    }));
  }

  function readImage(event: ChangeEvent<HTMLInputElement>, field: 'logoUrl' | 'bannerUrl') {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 900_000) {
      setError('Please choose an image under 900 KB (JPG, PNG, or WebP).');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setForm((current) => ({ ...current, [field]: String(reader.result) }));
    reader.readAsDataURL(file);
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
      setNotice(restaurant ? 'Restaurant settings saved.' : 'Your restaurant is now ready to manage.');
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
                <button type="button" className="shrink-0 rounded-lg bg-white px-3 py-2 text-xs font-black text-ink hover:bg-emerald-100 disabled:opacity-60" disabled={switching} onClick={() => void claimRestaurant(item.id)}>Manage</button>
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
          {restaurant && <span className={`w-fit rounded-full px-3 py-1.5 text-sm font-bold ${statusTone[form.status]}`}>{form.status === 'OPEN' ? '● Open for orders' : form.status === 'BUSY' ? '● Busy right now' : '● Closed'}</span>}
        </div>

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
        ) : workspace === 'orders' ? restaurant ? <RestaurantOrders restaurantId={restaurant.id} /> : <div className="rounded-3xl border border-dashed border-slate-300 bg-white px-6 py-16 text-center shadow-sm"><p className="text-lg font-black">Manage a restaurant to view orders</p><p className="mt-2 text-slate-500">Claim an existing restaurant or complete your restaurant profile first.</p></div> : workspace === 'profile' ? <form onSubmit={save} className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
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
                  return <div key={day} className="grid grid-cols-[1fr_auto] items-center gap-3 py-3 sm:grid-cols-[130px_1fr_1fr_auto]">
                    <span className="font-bold text-slate-700">{day.slice(0, 3)}</span>
                    <input className="field hidden !mb-0 sm:block" type="time" disabled={schedule.closed} value={schedule.open} onChange={(event) => updateHour(day, 'open', event.target.value)} />
                    <input className="field hidden !mb-0 sm:block" type="time" disabled={schedule.closed} value={schedule.close} onChange={(event) => updateHour(day, 'close', event.target.value)} />
                    <span className="text-sm text-slate-500 sm:hidden">{schedule.closed ? 'Closed' : `${schedule.open} – ${schedule.close}`}</span>
                    <label className="flex items-center gap-2 text-sm font-semibold text-slate-600"><input type="checkbox" checked={Boolean(schedule.closed)} onChange={(event) => updateHour(day, 'closed', event.target.checked)} /> Closed</label>
                  </div>;
                })}
              </div>
            </section>
          </div>

          <aside className="space-y-6">
            <section className="rounded-3xl bg-ink p-6 text-white shadow-sm">
              <p className="text-xs font-bold uppercase tracking-[.18em] text-emerald-200">Order availability</p>
              <h2 className="mt-2 text-xl font-black">Current restaurant status</h2>
              <div className="mt-5 grid gap-2">
                {(['OPEN', 'BUSY', 'CLOSED'] as const).map((status) => <button key={status} type="button" onClick={() => setForm({ ...form, status })} className={`rounded-xl border px-4 py-3 text-left text-sm font-bold transition ${form.status === status ? 'border-emerald-300 bg-emerald-400 text-ink' : 'border-white/15 text-white hover:bg-white/10'}`}>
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
                <label className="block text-sm font-bold text-slate-700">Minimum order
                  <div className="relative mt-1"><span className="absolute left-4 top-3 text-sm text-slate-500">RM</span><input className="field !mb-0 !pl-12" type="number" min="0" max="1000" step="0.5" value={(form.minimumOrderCents / 100).toFixed(2)} onChange={(event) => setForm({ ...form, minimumOrderCents: Math.round(Number(event.target.value) * 100) })} /></div>
                </label>
              </div>
            </section>
            {error && <p className="rounded-2xl bg-red-50 p-4 text-sm font-medium text-red-700">{error}</p>}
            {notice && <p className="rounded-2xl bg-emerald-50 p-4 text-sm font-medium text-emerald-800">{notice}</p>}
            <button className="w-full rounded-2xl bg-brand px-5 py-4 font-bold text-white shadow-sm transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-60" disabled={saving}>{saving ? 'Saving settings…' : restaurant ? 'Save changes' : 'Create restaurant'}</button>
            {restaurant && <button type="button" className="w-full text-sm font-bold text-slate-500 hover:text-ink" onClick={() => setForm(profileToForm(restaurant))}>Discard unsaved changes</button>}
          </aside>
        </form> : restaurant ? <MenuManager restaurantId={restaurant.id} /> : <div className="rounded-3xl border border-dashed border-slate-300 bg-white px-6 py-16 text-center shadow-sm"><p className="text-lg font-black">Create your restaurant profile first</p><p className="mt-2 text-slate-500">Save your restaurant details before adding categories and menu items.</p><button type="button" className="mt-5 rounded-xl bg-brand px-5 py-3 font-bold text-white" onClick={() => setWorkspace('profile')}>Complete restaurant profile</button></div>}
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

const money = new Intl.NumberFormat('en-MY', { style: 'currency', currency: 'MYR' });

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

function MenuManager({ restaurantId }: { restaurantId: string }) {
  const [categories, setCategories] = useState<MenuCategory[] | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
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

  useEffect(() => { void loadMenu(); }, []);

  async function deleteCategory(category: MenuCategory) {
    if (!window.confirm(`Delete “${category.name}”? Categories with menu items cannot be deleted.`)) return;
    try {
      await api(ownerPath(`/owner/menu/categories/${category.id}`, restaurantId), { method: 'DELETE' });
      setNotice('Category deleted.');
      void loadMenu();
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : 'Unable to delete category.'); }
  }

  async function deleteItem(item: ManagedMenuItem) {
    if (!window.confirm(`Delete “${item.name}”? This cannot be undone.`)) return;
    try {
      await api(ownerPath(`/owner/menu/items/${item.id}`, restaurantId), { method: 'DELETE' });
      setNotice('Menu item deleted.');
      void loadMenu();
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : 'Unable to delete item.'); }
  }

  async function notifyPromotion(item: ManagedMenuItem) {
    if (!window.confirm(`Notify customers about the promotion on “${item.name}”?`)) return;
    try {
      const response = await api<{ promotionRecipientCount: number }>(ownerPath(`/owner/menu/items/${item.id}/promotion/notify`, restaurantId), { method: 'POST' });
      setNotice(`Promotion sent to ${response.promotionRecipientCount} customer${response.promotionRecipientCount === 1 ? '' : 's'}.`);
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : 'Unable to notify customers about this promotion.'); }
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
            {category.items.map((item) => <MenuItemRow key={item.id} item={item} onEdit={() => setItemEditor({ item, categoryId: category.id })} onDelete={() => void deleteItem(item)} onNotifyPromotion={() => void notifyPromotion(item)} />)}
          </div>}
        </section>)}
      </div>}
      {categoryEditor && <CategoryEditor restaurantId={restaurantId} category={categoryEditor.category} onClose={() => setCategoryEditor(null)} onSaved={(message) => { setCategoryEditor(null); setNotice(message); void loadMenu(); }} onError={setError} />}
      {itemEditor && <MenuItemEditor restaurantId={restaurantId} key={itemEditor.item?.id || `new-${itemEditor.categoryId}`} item={itemEditor.item} categoryId={itemEditor.categoryId} categories={categories || []} onClose={() => setItemEditor(null)} onSaved={(message) => { setItemEditor(null); setNotice(message); void loadMenu(); }} />}
    </div>
  );
}

function MenuStat({ label, value, note }: { label: string; value: string; note: string }) {
  return <div className="rounded-2xl bg-white p-5 shadow-sm ring-1 ring-slate-200"><p className="text-sm font-medium text-slate-500">{label}</p><p className="mt-2 text-3xl font-black">{value}</p><p className="mt-1 text-xs text-slate-400">{note}</p></div>;
}

function MenuItemRow({ item, onEdit, onDelete, onNotifyPromotion }: { item: ManagedMenuItem; onEdit: () => void; onDelete: () => void; onNotifyPromotion: () => void }) {
  const salePrice = currentDiscountedPrice(item);
  const discount = item.discount;
  const canNotifyPromotion = Boolean(discount?.isActive && (!discount.endsAt || new Date(discount.endsAt) > new Date()));
  return <div className="flex gap-4 p-5 sm:items-center sm:px-6">
    <div className="grid h-16 w-16 shrink-0 place-items-center overflow-hidden rounded-2xl bg-sage font-black text-brand">{item.imageUrl ? <img src={item.imageUrl} alt="" className="h-full w-full object-cover" /> : item.name.slice(0, 1).toUpperCase()}</div>
    <div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><p className="font-black">{item.name}</p><span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${item.isAvailable ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-600'}`}>{item.isAvailable ? 'Available' : 'Unavailable'}</span>{salePrice < item.basePriceCents && <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[11px] font-bold text-rose-700">{discount?.discountType === 'PERCENTAGE' ? `${discount.value}% off` : 'Sale'}</span>}</div><p className="mt-1 line-clamp-1 text-sm text-slate-500">{item.description || 'No description yet.'}</p><p className="mt-2 text-xs font-semibold text-slate-400">{item.preparationTimeMinutes} min prep · {item.variations.length} variation group{item.variations.length === 1 ? '' : 's'} · {item.addOnGroups.length} add-on group{item.addOnGroups.length === 1 ? '' : 's'}</p></div>
    <div className="hidden text-right sm:block"><p className="font-black text-brand">{money.format(salePrice / 100)}</p>{salePrice < item.basePriceCents && <p className="text-xs text-slate-400 line-through">{money.format(item.basePriceCents / 100)}</p>}</div>
    <div className="flex shrink-0 flex-col gap-1">{canNotifyPromotion && <button type="button" className="rounded-lg px-2 py-1.5 text-sm font-bold text-amber-700 hover:bg-amber-50" onClick={onNotifyPromotion}>Notify customers</button>}<button type="button" className="rounded-lg px-2 py-1.5 text-sm font-bold text-brand hover:bg-sage" onClick={onEdit}>Edit</button><button type="button" className="rounded-lg px-2 py-1.5 text-sm font-bold text-red-600 hover:bg-red-50" onClick={onDelete}>Delete</button></div>
  </div>;
}

function CategoryEditor({ restaurantId, category, onClose, onSaved, onError }: { restaurantId: string; category?: MenuCategory; onClose: () => void; onSaved: (message: string) => void; onError: (message: string) => void }) {
  const [form, setForm] = useState<MenuCategoryDraft>(category ? { name: category.name, description: category.description || '', isAvailable: category.isAvailable, displayOrder: category.displayOrder } : blankCategory());
  const [saving, setSaving] = useState(false);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSaving(true); onError('');
    try {
      await api(ownerPath(category ? `/owner/menu/categories/${category.id}` : '/owner/menu/categories', restaurantId), { method: category ? 'PUT' : 'POST', body: JSON.stringify(form) });
      onSaved(category ? 'Category updated.' : 'Category created.');
    } catch (requestError) { onError(requestError instanceof Error ? requestError.message : 'Unable to save category.'); } finally { setSaving(false); }
  }
  return <Modal title={category ? 'Edit menu category' : 'New menu category'} onClose={onClose}>
    <form onSubmit={save} className="space-y-4"><label className="block text-sm font-bold text-slate-700">Category name<input className="field mt-1 !mb-0" required value={form.name} placeholder="e.g. Signature Mains" onChange={(event) => setForm({ ...form, name: event.target.value })} /></label><label className="block text-sm font-bold text-slate-700">Short description <span className="font-normal text-slate-400">(optional)</span><textarea className="field mt-1 min-h-20 !mb-0" maxLength={300} value={form.description} placeholder="A short introduction for this category" onChange={(event) => setForm({ ...form, description: event.target.value })} /></label><div className="grid grid-cols-2 gap-4"><label className="block text-sm font-bold text-slate-700">Display order<input className="field mt-1 !mb-0" type="number" min="0" value={form.displayOrder} onChange={(event) => setForm({ ...form, displayOrder: Number(event.target.value) })} /></label><label className="flex items-center gap-2 self-end pb-3 text-sm font-bold text-slate-700"><input type="checkbox" checked={form.isAvailable} onChange={(event) => setForm({ ...form, isAvailable: event.target.checked })} /> Visible to customers</label></div><ModalActions saving={saving} submitLabel={category ? 'Save category' : 'Create category'} onClose={onClose} /></form>
  </Modal>;
}

function MenuItemEditor({ restaurantId, item, categoryId, categories, onClose, onSaved }: { restaurantId: string; item?: ManagedMenuItem; categoryId: string; categories: MenuCategory[]; onClose: () => void; onSaved: (message: string) => void }) {
  const [form, setForm] = useState<MenuItemDraft>(item ? menuItemToDraft(item) : blankMenuItem(categoryId));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  function updateGroups(key: 'variations' | 'addOnGroups', groups: MenuChoiceGroup[]) { setForm((current) => ({ ...current, [key]: groups })); }
  function readImage(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]; if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 900_000) { setError('Use a JPG, PNG, or WebP image under 900 KB.'); return; }
    const reader = new FileReader(); reader.onload = () => setForm((current) => ({ ...current, imageUrl: String(reader.result) })); reader.readAsDataURL(file);
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError('');
    const invalidGroup = [...form.variations, ...form.addOnGroups].some((group) => !group.name.trim() || group.options.some((option) => !option.name.trim()) || group.minSelections > group.maxSelections || (group.isRequired && group.minSelections === 0));
    if (invalidGroup) { setError('Each choice group needs a name, named options, and valid selection limits.'); return; }
    if (form.discount && form.discount.endsAt && new Date(form.discount.endsAt) <= new Date(form.discount.startsAt)) { setError('Discount end time must be after its start time.'); return; }
    setSaving(true);
    const payload = { ...form, discount: form.discount ? { ...form.discount, startsAt: new Date(form.discount.startsAt).toISOString(), endsAt: form.discount.endsAt ? new Date(form.discount.endsAt).toISOString() : null } : null };
    try {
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

function MoneyInput({ label, cents, onChange }: { label: string; cents: number; onChange: (cents: number) => void }) {
  return <label className="block text-sm font-bold text-slate-700">{label}<div className="relative mt-1"><span className="absolute left-4 top-3 text-sm text-slate-500">RM</span><input className="field !mb-0 !pl-12" type="number" min="0" max="10000" step="0.01" value={(cents / 100).toFixed(2)} onChange={(event) => onChange(Math.round(Number(event.target.value) * 100))} /></div></label>;
}

function ChoiceGroupEditor({ title, description, groups, onChange }: { title: string; description: string; groups: MenuChoiceGroup[]; onChange: (groups: MenuChoiceGroup[]) => void }) {
  function updateGroup(index: number, changes: Partial<MenuChoiceGroup>) { onChange(groups.map((group, groupIndex) => groupIndex === index ? { ...group, ...changes } : group)); }
  function updateOption(groupIndex: number, optionIndex: number, changes: Partial<MenuOption>) { onChange(groups.map((group, index) => index === groupIndex ? { ...group, options: group.options.map((option, optionIndexValue) => optionIndexValue === optionIndex ? { ...option, ...changes } : option) } : group)); }
  return <section className="rounded-2xl border border-slate-200 p-5"><div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start"><div><p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Customer choices</p><h3 className="mt-1 text-lg font-black">{title}</h3><p className="mt-1 text-sm text-slate-500">{description}</p></div><button type="button" className="rounded-xl border border-brand px-3 py-2 text-sm font-bold text-brand hover:bg-sage" onClick={() => onChange([...groups, blankChoiceGroup()])}>Add group</button></div>{groups.length === 0 ? <p className="mt-5 rounded-xl bg-slate-50 p-4 text-sm text-slate-500">No {title.toLowerCase()} yet.</p> : <div className="mt-5 space-y-4">{groups.map((group, groupIndex) => <div key={groupIndex} className="rounded-xl bg-slate-50 p-4"><div className="grid gap-3 sm:grid-cols-[1fr_105px_105px_auto]"><label className="block text-sm font-bold text-slate-700">Group name<input className="field mt-1 !mb-0" value={group.name} placeholder={title === 'Variations' ? 'e.g. Choose your size' : 'e.g. Extras'} onChange={(event) => updateGroup(groupIndex, { name: event.target.value })} /></label><label className="block text-sm font-bold text-slate-700">Min<select className="field mt-1 !mb-0 bg-white" value={group.minSelections} onChange={(event) => updateGroup(groupIndex, { minSelections: Number(event.target.value) })}>{[0, 1, 2, 3, 4, 5].map((value) => <option key={value} value={value}>{value}</option>)}</select></label><label className="block text-sm font-bold text-slate-700">Max<select className="field mt-1 !mb-0 bg-white" value={group.maxSelections} onChange={(event) => updateGroup(groupIndex, { maxSelections: Number(event.target.value) })}>{[1, 2, 3, 4, 5, 6].map((value) => <option key={value} value={value}>{value}</option>)}</select></label><button type="button" className="self-end rounded-lg px-2 py-3 text-sm font-bold text-red-600 hover:bg-red-100" onClick={() => onChange(groups.filter((_, index) => index !== groupIndex))}>Remove</button></div><label className="mt-3 flex items-center gap-2 text-sm font-bold text-slate-700"><input type="checkbox" checked={group.isRequired} onChange={(event) => updateGroup(groupIndex, { isRequired: event.target.checked, minSelections: event.target.checked && group.minSelections === 0 ? 1 : group.minSelections })} /> Required choice</label><div className="mt-4 space-y-2">{group.options.map((option, optionIndex) => <div key={optionIndex} className="grid gap-2 sm:grid-cols-[1fr_130px_auto_auto]"><input className="field !mb-0" value={option.name} placeholder="Option name" onChange={(event) => updateOption(groupIndex, optionIndex, { name: event.target.value })} /><MoneyInput label="" cents={option.priceCents} onChange={(priceCents) => updateOption(groupIndex, optionIndex, { priceCents })} /><label className="flex items-center gap-2 self-center text-xs font-bold text-slate-600"><input type="checkbox" checked={option.isAvailable} onChange={(event) => updateOption(groupIndex, optionIndex, { isAvailable: event.target.checked })} /> Available</label><button type="button" className="rounded-lg px-2 text-sm font-bold text-red-600 hover:bg-red-100" disabled={group.options.length === 1} onClick={() => updateGroup(groupIndex, { options: group.options.filter((_, index) => index !== optionIndex) })}>×</button></div>)}<button type="button" className="mt-1 text-sm font-bold text-brand hover:underline" onClick={() => updateGroup(groupIndex, { options: [...group.options, blankOption()] })}>+ Add option</button></div></div>)}</div>}</section>;
}

function DiscountEditor({ discount, basePriceCents, onChange }: { discount: MenuDiscount | null; basePriceCents: number; onChange: (discount: MenuDiscount | null) => void }) {
  const enabled = Boolean(discount);
  const setEnabled = (value: boolean) => onChange(value ? { discountType: 'PERCENTAGE', value: 10, startsAt: localDateTime(), endsAt: null, isActive: true } : null);
  return <section className="rounded-2xl border border-rose-100 bg-rose-50/50 p-5"><div className="flex items-start justify-between gap-4"><div><p className="text-xs font-bold uppercase tracking-[.16em] text-rose-600">Promotion</p><h3 className="mt-1 text-lg font-black">Item discount</h3><p className="mt-1 text-sm text-slate-500">Set a live or scheduled promotional price for this item.</p></div><label className="flex items-center gap-2 text-sm font-bold text-slate-700"><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} /> Enable</label></div>{discount && <div className="mt-5 grid gap-4 sm:grid-cols-2"><label className="block text-sm font-bold text-slate-700">Discount type<select className="field mt-1 !mb-0 bg-white" value={discount.discountType} onChange={(event) => onChange({ ...discount, discountType: event.target.value as MenuDiscount['discountType'], value: event.target.value === 'PERCENTAGE' ? Math.min(discount.value, 100) : discount.value })}><option value="PERCENTAGE">Percentage off</option><option value="FIXED_AMOUNT">Fixed amount off</option></select></label>{discount.discountType === 'PERCENTAGE' ? <label className="block text-sm font-bold text-slate-700">Percentage<input className="field mt-1 !mb-0" type="number" min="1" max="100" value={discount.value} onChange={(event) => onChange({ ...discount, value: Number(event.target.value) })} /></label> : <MoneyInput label="Amount off" cents={discount.value} onChange={(value) => onChange({ ...discount, value })} />}<label className="block text-sm font-bold text-slate-700">Starts<input className="field mt-1 !mb-0" type="datetime-local" value={toLocalControlValue(discount.startsAt)} onChange={(event) => onChange({ ...discount, startsAt: event.target.value })} /></label><label className="block text-sm font-bold text-slate-700">Ends <span className="font-normal text-slate-400">(optional)</span><input className="field mt-1 !mb-0" type="datetime-local" value={toLocalControlValue(discount.endsAt)} onChange={(event) => onChange({ ...discount, endsAt: event.target.value || null })} /></label><label className="flex items-center gap-2 text-sm font-bold text-slate-700 sm:col-span-2"><input type="checkbox" checked={discount.isActive} onChange={(event) => onChange({ ...discount, isActive: event.target.checked })} /> Promotion is active</label><p className="sm:col-span-2 rounded-xl bg-white px-4 py-3 text-sm font-bold text-rose-700">Customer price: {money.format((discount.discountType === 'PERCENTAGE' ? Math.max(0, Math.round(basePriceCents * (1 - discount.value / 100))) : Math.max(0, basePriceCents - discount.value)) / 100)}</p></div>}</section>;
}

function Modal({ title, children, onClose, wide = false, eyebrow = 'Menu editor' }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean; eyebrow?: string }) {
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);

  return <div className="fixed inset-0 z-50 flex items-end bg-ink/40 p-0 sm:items-center sm:justify-center sm:p-6"><div className={`max-h-[94vh] w-full overflow-y-auto rounded-t-3xl bg-white p-5 shadow-2xl sm:rounded-3xl sm:p-7 ${wide ? 'sm:max-w-4xl' : 'sm:max-w-xl'}`} role="dialog" aria-modal="true" aria-label={title}><div className="mb-6 flex items-start justify-between gap-4"><div><p className="text-xs font-bold uppercase tracking-[.16em] text-brand">{eyebrow}</p><h2 className="mt-1 text-2xl font-black">{title}</h2></div><button type="button" className="grid h-9 w-9 place-items-center rounded-full text-xl text-slate-500 hover:bg-slate-100" aria-label="Close" onClick={onClose}>×</button></div>{children}</div></div>;
}

function ModalActions({ saving, submitLabel, onClose }: { saving: boolean; submitLabel: string; onClose: () => void }) {
  return <div className="flex flex-col-reverse gap-3 border-t border-slate-100 pt-5 sm:flex-row sm:justify-end"><button type="button" className="rounded-xl px-5 py-3 text-sm font-bold text-slate-600 hover:bg-slate-100" onClick={onClose}>Cancel</button><button className="rounded-xl bg-brand px-5 py-3 text-sm font-bold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-60" disabled={saving}>{saving ? 'Saving…' : submitLabel}</button></div>;
}

function CustomerDashboard({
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

function PublicCard({ children }: { children: ReactNode }) {
  return <AuthLayout>{children}</AuthLayout>;
}

function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="grid min-h-screen place-items-center bg-cream px-5 py-10">
      <div className="w-full max-w-md rounded-3xl bg-white p-8 shadow-sm">
        <Brand />
        {children}
      </div>
    </div>
  );
}

function Brand() {
  return (
    <div>
      <span className="text-xl font-black text-brand">Mahbub</span>
      <span className="ml-2 text-sm text-slate-500">Food delivery</span>
    </div>
  );
}

function StatusBadge({ status }: { status: 'checking' | 'success' | 'error' }) {
  const styles = {
    checking: 'bg-sage text-brand',
    success: 'bg-emerald-100 text-emerald-800',
    error: 'bg-red-100 text-red-800',
  };
  const label = status === 'checking' ? 'Please wait' : status === 'success' ? 'All set' : 'Action needed';

  return (
    <span className={`inline-flex rounded-full px-3 py-1 text-xs font-bold uppercase tracking-wider ${styles[status]}`}>
      {label}
    </span>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
