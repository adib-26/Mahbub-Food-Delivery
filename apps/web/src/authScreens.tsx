import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, startSession } from './api';
import { type ApiUser, type CustomerUser, toCustomerUser, Brand } from './shared';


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


export function AuthorityLogin({ notice, onLogin, onBack }: { notice?: string; onLogin: (user: CustomerUser) => void; onBack: () => void }) {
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


export function Auth({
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


export function useResendVerification(email: string) {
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


export function VerifyEmail({ onContinue }: { onContinue: () => void }) {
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


export function ForgotPassword({ onBack }: { onBack: () => void }) {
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


export function ResetPassword({ onContinue }: { onContinue: () => void }) {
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
