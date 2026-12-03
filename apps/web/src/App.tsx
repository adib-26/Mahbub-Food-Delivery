import { useEffect, useState, lazy, Suspense } from 'react';
import { api, ApiError, clearSession, SESSION_ENDED_EVENT, signOut, type SessionEndReason } from './api';
import { type ApiUser, type CustomerUser, toCustomerUser } from './shared';
import { AuthorityLogin, Auth, VerifyEmail, ForgotPassword, ResetPassword } from './authScreens';

const CustomerDashboard = lazy(() =>
  import(/* webpackChunkName: "customer" */ './customerWorkspace').then((module) => ({
    default: module.CustomerDashboard,
  })),
);
const RestaurantDashboard = lazy(() =>
  import(/* webpackChunkName: "restaurant" */ './ownerWorkspace').then((module) => ({
    default: module.RestaurantDashboard,
  })),
);
const RiderDashboard = lazy(() =>
  import(/* webpackChunkName: "rider" */ './riderWorkspace').then((module) => ({ default: module.RiderDashboard })),
);
const RiderAuthorityPage = lazy(() =>
  import(/* webpackChunkName: "authority" */ './authorityWorkspace').then((module) => ({
    default: module.RiderAuthorityPage,
  })),
);

function readPath() {
  const path = window.location.pathname.replace(/\/+$/, '');
  return path || '/';
}

export function App() {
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
      setSessionNotice(
        reason === 'signed-out-elsewhere'
          ? 'You signed out in another tab.'
          : 'Your session has expired. Please sign in again.',
      );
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
  if (path === '/authority/login')
    return (
      <AuthorityLogin
        onLogin={(nextUser) => {
          handleLogin(nextUser);
          navigate('/authority/riders');
        }}
        onBack={() => navigate('/')}
      />
    );

  if (loading) {
    return <div className="grid min-h-screen place-items-center bg-cream text-ink">Loading your account…</div>;
  }

  if (!user) {
    return path === '/authority/riders' ? (
      <AuthorityLogin
        notice={sessionNotice}
        onLogin={(nextUser) => {
          handleLogin(nextUser);
          navigate('/authority/riders');
        }}
        onBack={() => navigate('/')}
      />
    ) : (
      <Auth notice={sessionNotice} onLogin={handleLogin} onForgotPassword={() => navigate('/forgot-password')} />
    );
  }

  if (path === '/authority/riders' && !user.isAuthorityAdmin) {
    return (
      <div className="grid min-h-screen place-items-center bg-cream px-5 text-center text-ink">
        <div>
          <h1 className="text-3xl font-black">Authority access required</h1>
          <p className="mt-2 text-slate-500">
            Only rider-authority administrators can review verification submissions.
          </p>
          <button
            type="button"
            className="mt-6 rounded-xl bg-brand px-5 py-3 font-bold text-white"
            onClick={() => navigate('/')}
          >
            Back to account
          </button>
        </div>
      </div>
    );
  }

  return (
    <Suspense
      fallback={<div className="grid min-h-screen place-items-center bg-cream text-ink">Loading your account…</div>}
    >
      {path === '/authority/riders' && user.isAuthorityAdmin ? (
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
      )}
    </Suspense>
  );
}
