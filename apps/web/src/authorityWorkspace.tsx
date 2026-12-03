import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { api } from './api';
import { AuthorityAnalyticsPanel } from './analytics';
import { AuthoritySupportPanel } from './support';
import { type CustomerUser, formatMoney, type RiderVehicle, type RiderProfile, type RiderDocument, riderStatusStyle, riderStatusLabel, Brand, money, Modal, StatusMetric } from './shared';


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


function RestaurantListingQueue() {
  const [rows, setRows] = useState<Array<{ id: string; name: string; city: string; ownerName: string | null; ownerEmail: string | null }>>([]);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState('');

  useEffect(() => {
    api<{ restaurants: Array<{ id: string; name: string; city: string; ownerName: string | null; ownerEmail: string | null }> }>('/admin/restaurants?listing=PENDING')
      .then((response) => setRows(response.restaurants))
      .catch((requestError) => setError(requestError instanceof Error ? requestError.message : 'Unable to load restaurant listings.'));
  }, []);

  async function decide(id: string, decision: 'APPROVED' | 'REJECTED') {
    setBusyId(id);
    setError('');
    try {
      await api(`/admin/restaurants/${id}/listing`, { method: 'POST', body: JSON.stringify({ decision }) });
      setRows((current) => current.filter((row) => row.id !== id));
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to update this listing.');
    } finally {
      setBusyId('');
    }
  }

  return <section className="mb-8 rounded-3xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
    <p className="text-sm font-bold uppercase tracking-[.18em] text-brand">Restaurant listings</p>
    <h2 className="mt-2 text-2xl font-black">Waiting for approval</h2>
    <p className="mt-2 max-w-2xl text-sm text-slate-500">New restaurants and newly claimed listings stay hidden from customers until they are approved.</p>
    {error && <p className="mt-4 rounded-2xl bg-red-50 p-3 text-sm text-red-700">{error}</p>}
    {rows.length === 0 ? <p className="mt-4 text-sm text-slate-500">No restaurants are waiting for approval.</p> : <ul className="mt-4 space-y-3">{rows.map((row) => <li key={row.id} className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 p-4"><div><p className="font-black">{row.name}</p><p className="text-sm text-slate-500">{row.city}{row.ownerName ? ` · ${row.ownerName}` : ''}{row.ownerEmail ? ` · ${row.ownerEmail}` : ''}</p></div><div className="flex gap-2"><button type="button" disabled={busyId === row.id} className="rounded-xl bg-brand px-3 py-2 text-sm font-bold text-white disabled:opacity-60" onClick={() => void decide(row.id, 'APPROVED')}>Approve</button><button type="button" disabled={busyId === row.id} className="rounded-xl border border-red-200 px-3 py-2 text-sm font-bold text-red-700 disabled:opacity-60" onClick={() => void decide(row.id, 'REJECTED')}>Reject</button></div></li>)}</ul>}
  </section>;
}


export function RiderAuthorityPage({ user, onNavigate, onSignOut }: { user: CustomerUser; onNavigate: (path: string) => void; onSignOut: () => void }) {
  const [activeTab, setActiveTab] = useState<AuthorityTab>('analytics');
  const tabRefs = useRef<Record<AuthorityTab, HTMLButtonElement | null>>({
    analytics: null,
    verification: null,
    payouts: null,
    support: null,
  });
  const [riders, setRiders] = useState<AdminRider[] | null>(null);
  const [riderOffset, setRiderOffset] = useState<number | null>(null);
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

  async function load(offset = 0) {
    const response = await api<{ riders: AdminRider[]; nextOffset: number | null }>(`/admin/riders?limit=24&offset=${offset}`);
    setRiders((current) => offset === 0 ? response.riders : [...(current || []), ...response.riders]);
    setRiderOffset(response.nextOffset);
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
        <RestaurantListingQueue />
        <div className="flex flex-wrap items-end justify-between gap-4"><div><p className="text-sm font-bold uppercase tracking-[.18em] text-brand">Operations control</p><h1 className="mt-2 text-3xl font-black tracking-tight sm:text-4xl">Rider verification queue</h1><p className="mt-2 max-w-2xl text-slate-500">Approve verified riders before they can switch online. The queue includes vehicle information and the submitted document evidence.</p></div><button type="button" disabled={isRefreshing || Boolean(busyId)} className="rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-bold text-ink shadow-sm hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60" onClick={() => void refreshQueue()}>{isRefreshing ? 'Refreshing…' : 'Refresh queue'}</button></div>{error && <p className="mt-5 rounded-2xl bg-red-50 p-4 text-sm text-red-700">{error}</p>}{notice && <p className="mt-5 rounded-2xl bg-emerald-50 p-4 text-sm text-emerald-800">{notice}</p>}
        {!riders ? <p className="mt-8 text-slate-500">Loading verification queue…</p> : riders.length === 0 ? <p className="mt-8 rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-slate-500">No rider accounts have been registered.</p> : <div className="mt-8 grid gap-5 xl:grid-cols-2">{riders.map((rider) => <article key={rider.id} className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-slate-200"><div className="flex flex-wrap items-start justify-between gap-3"><div><h2 className="text-xl font-black">{rider.fullName}</h2><p className="mt-1 text-sm text-slate-500">{rider.email}{rider.phone ? ` · ${rider.phone}` : ''}</p></div><span className={`rounded-full px-3 py-1 text-xs font-black ${riderStatusStyle(rider.verificationStatus)}`}>{riderStatusLabel(rider.verificationStatus)}</span></div><div className="mt-4 rounded-xl bg-slate-50 p-4 text-sm"><p><span className="font-bold">Vehicle:</span> {rider.activeVehicle ? `${riderStatusLabel(rider.activeVehicle.vehicleType)}${rider.activeVehicle.plateNumber ? ` · ${rider.activeVehicle.plateNumber}` : ''}${rider.activeVehicle.make ? ` · ${rider.activeVehicle.make} ${rider.activeVehicle.model || ''}` : ''}` : 'No active vehicle'}</p><p className="mt-1"><span className="font-bold">Availability:</span> {riderStatusLabel(rider.availabilityStatus)}</p>{rider.verificationSubmittedAt && <p className="mt-1"><span className="font-bold">Submitted:</span> {new Date(rider.verificationSubmittedAt).toLocaleString('en-MY')}</p>}</div><section className="mt-5" aria-label={`${rider.fullName} verification documents`}><div className="mb-3 flex items-center justify-between gap-3"><h3 className="text-sm font-black text-ink">Submitted documents</h3><span className="text-xs text-slate-500">Select a document to review it in full.</span></div><div className="grid grid-cols-1 gap-3 sm:grid-cols-2">{rider.documents.length === 0 ? <p className="col-span-full rounded-xl border border-dashed border-slate-300 bg-slate-50 p-4 text-sm text-slate-500">No documents submitted.</p> : rider.documents.map((document) => <AuthorityDocumentCard key={document.id} document={document} disabled={Boolean(busyId)} deleting={busyId === `${rider.id}-${document.id}-delete`} onPreview={() => setPreview({ riderName: rider.fullName, document })} onDelete={() => void removeDocument(rider, document)} />)}</div></section><div className="mt-5 flex flex-wrap gap-3"><button type="button" disabled={Boolean(busyId)} className="rounded-xl bg-brand px-4 py-3 text-sm font-bold text-white disabled:opacity-60" onClick={() => void review(rider, 'APPROVED')}>{busyId === `${rider.id}-APPROVED` ? 'Approving…' : 'Approve rider'}</button><button type="button" disabled={Boolean(busyId)} className="rounded-xl border border-red-200 px-4 py-3 text-sm font-bold text-red-700 hover:bg-red-50 disabled:opacity-60" onClick={() => void review(rider, 'REJECTED')}>{busyId === `${rider.id}-REJECTED` ? 'Rejecting…' : 'Reject'}</button><button type="button" disabled={Boolean(busyId)} className="rounded-xl border border-slate-300 px-4 py-3 text-sm font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-60" onClick={() => void review(rider, 'SUSPENDED')}>{busyId === `${rider.id}-SUSPENDED` ? 'Suspending…' : 'Suspend'}</button><button type="button" disabled={Boolean(busyId)} className="rounded-xl border border-amber-200 px-4 py-3 text-sm font-bold text-amber-800 hover:bg-amber-50 disabled:opacity-60" onClick={() => void cancelVerification(rider)}>{busyId === `${rider.id}-cancel` ? 'Cancelling…' : 'Cancel submission'}</button></div></article>)}</div>}{riderOffset !== null && <button type="button" className="mt-5 rounded-xl border border-brand bg-white px-4 py-3 text-sm font-bold text-brand" onClick={() => void load(riderOffset).catch((requestError) => setError(requestError instanceof Error ? requestError.message : 'Unable to load more riders.'))}>Show more riders</button>}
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
