import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from './api';
import { type CustomerUser, days, type DeliveryAddress, formatMoney, formatDeliveryAddress, paymentMethodLabel, type RiderVehicle, type RiderProfile, type RiderDocument, riderStatusStyle, riderStatusLabel, Brand, Modal, StatusMetric } from './shared';
import { directionsUrl, distanceKm, playAlertChime, timeAgo, unlockAlertSound, usePolling } from './live';
import { imageErrorMessage, prepareImageUpload } from './images';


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
  restaurantCity?: string | null;
  restaurantPhone?: string | null;
  restaurantLatitude?: number | null;
  restaurantLongitude?: number | null;
  // Null in the ready-for-pickup list: contact details are released after pickup.
  customerName: string | null;
  customerPhone: string | null;
  items: Array<{ itemName: string; quantity: number }>;
};

function phoneHref(phone: string) {
  return `tel:${phone.replace(/[^\d+]/g, '')}`;
}

// Payout records use their own colours: an approved payout is still unpaid, unlike an
// approved rider, so it must not share the green used for "paid".
function payoutStatusStyle(status: string) {
  if (status === 'PAID') return 'bg-emerald-100 text-emerald-800';
  if (status === 'APPROVED') return 'bg-sky-100 text-sky-800';
  if (status === 'VOID') return 'bg-red-100 text-red-800';
  return 'bg-amber-100 text-amber-800';
}

function restaurantLocation(order: RiderOrder) {
  return typeof order.restaurantLatitude === 'number' && typeof order.restaurantLongitude === 'number'
    ? { latitude: order.restaurantLatitude, longitude: order.restaurantLongitude }
    : null;
}

function locationErrorMessage(error: unknown) {
  // GeolocationPositionError is not an Error, so check its code.
  const code = typeof error === 'object' && error && 'code' in error ? Number((error as { code: unknown }).code) : 0;
  if (code === 1) return 'Location access is blocked. Allow location for this site in your browser settings, then try again.';
  if (code === 2) return 'Your location is unavailable right now. Move to an open area or turn on GPS, then try again.';
  if (code === 3) return 'Getting your location took too long. Try again.';
  return error instanceof Error ? error.message : 'Unable to read your location.';
}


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
  // Phone photos are scaled down first; the API accepts images up to about 1.1 MB.
  return prepareImageUpload(file, { maxDimension: 1600 });
}


export function RiderDashboard({ user, onSignOut }: { user: CustomerUser; onSignOut: () => void }) {
  const [dashboard, setDashboard] = useState<RiderDashboardData | null>(null);
  const [tab, setTab] = useState<'DISPATCH' | 'ONBOARDING' | 'EARNINGS'>('DISPATCH');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState('');
  const [deliveryOrder, setDeliveryOrder] = useState<RiderOrder | null>(null);
  const [deliveryFile, setDeliveryFile] = useState<File | null>(null);
  const [recipientName, setRecipientName] = useState('');
  const [deliveryNote, setDeliveryNote] = useState('');
  const [releaseOrder, setReleaseOrder] = useState<RiderOrder | null>(null);
  const [releaseReason, setReleaseReason] = useState('');
  const [verificationType, setVerificationType] = useState<RiderDocument['documentType']>('NATIONAL_ID');
  const [verificationExpiry, setVerificationExpiry] = useState('');
  const [verificationFile, setVerificationFile] = useState<File | null>(null);
  // Changing the key clears the file input after a successful upload.
  const [verificationInputKey, setVerificationInputKey] = useState(0);
  const [profileForm, setProfileForm] = useState({ emergencyContactName: '', emergencyContactPhone: '' });
  const [vehicleForm, setVehicleForm] = useState<RiderVehicleForm>(emptyRiderVehicleForm);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [refreshError, setRefreshError] = useState('');
  const knownAvailableIds = useRef<Set<string> | null>(null);

  async function loadDashboard(updateForms = false) {
    const response = await api<RiderDashboardData>('/rider/dashboard');
    // A short chime when a new ready order appears (sound is unlocked when going online).
    if (knownAvailableIds.current && response.availableOrders.some((order) => !knownAvailableIds.current!.has(order.id))) playAlertChime();
    knownAvailableIds.current = new Set(response.availableOrders.map((order) => order.id));
    setDashboard(response);
    setLastUpdated(new Date());
    setRefreshError('');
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

  function loadInitial() {
    setError('');
    loadDashboard(true).catch((requestError) => setError(requestError instanceof Error ? requestError.message : 'Unable to load the rider workspace.'));
  }

  useEffect(loadInitial, []);

  // New ready orders and changes made by restaurants and operations show up on their own:
  // every 15 seconds while working, every minute while offline. Paused when the phone sleeps.
  const working = dashboard?.profile.availabilityStatus === 'ONLINE' || dashboard?.profile.availabilityStatus === 'ON_DELIVERY';
  usePolling(
    () => loadDashboard().catch((requestError) => setRefreshError(requestError instanceof Error ? requestError.message : 'Connection lost.')),
    working ? 15_000 : 60_000,
    { enabled: Boolean(dashboard) },
  );

  async function act(path: string, successMessage: string, body?: unknown, method = 'POST') {
    setError('');
    setNotice('');
    setBusyId(path);
    try {
      await api(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
      setNotice(successMessage);
      return true;
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Unable to update this order.');
      return false;
    } finally {
      setBusyId('');
      // Reload after failures too: a 404 or 409 usually means the card on screen is out of date.
      await loadDashboard().catch(() => undefined);
    }
  }

  function currentPosition() {
    return new Promise<GeolocationPosition>((resolve, reject) => {
      if (!navigator.geolocation) {
        reject(new Error('Location is not supported by this browser.'));
        return;
      }
      navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 12_000, maximumAge: 30_000 });
    });
  }

  async function updateLocation(successMessage = 'Current location updated.') {
    // Busy from the start: waiting for GPS can take several seconds.
    setBusyId('location');
    setError('');
    let position: GeolocationPosition;
    try {
      position = await currentPosition();
    } catch (locationError) {
      setBusyId('');
      setError(locationErrorMessage(locationError));
      return false;
    }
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
      // This click is the user gesture browsers require before a page may play sound.
      unlockAlertSound();
      const locationUpdated = await updateLocation('Location updated.');
      if (!locationUpdated) return;
    }
    await act('/rider/availability', nextStatus === 'ONLINE' ? 'You are online. New ready orders appear below automatically.' : 'You are offline.', { status: nextStatus }, 'PATCH');
  }

  async function acceptPickup(order: RiderOrder) {
    const shortId = order.id.slice(0, 8).toUpperCase();
    if (!window.confirm(`Accept order ${shortId} from ${order.restaurantName}? It is assigned to you right away, so head to the restaurant to collect it.`)) return;
    await act(`/rider/orders/${order.id}/pickup`, `Order ${shortId} is yours. Head to ${order.restaurantName} to collect it.`);
  }

  async function releaseDelivery(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!releaseOrder) return;
    const shortId = releaseOrder.id.slice(0, 8).toUpperCase();
    const released = await act(`/rider/orders/${releaseOrder.id}/release`, `Order ${shortId} was released and is back in the ready queue for another rider.`, { reason: releaseReason.trim() });
    if (released) {
      setReleaseOrder(null);
      setReleaseReason('');
    }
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
    if (verificationType !== 'NATIONAL_ID' && !verificationExpiry) {
      setError('Enter the expiry date for this document.');
      return;
    }
    setBusyId('verification');
    setError('');
    try {
      const documentUrl = await fileToDataUrl(verificationFile);
      const response = await api<{ message: string }>('/rider/verification/submit', {
        method: 'POST',
        body: JSON.stringify({ documents: [{ documentType: verificationType, documentUrl, expiresAt: verificationExpiry || null }] }),
      });
      await loadDashboard();
      setVerificationFile(null);
      setVerificationExpiry('');
      setVerificationInputKey((key) => key + 1);
      setNotice(response.message);
    } catch (requestError) {
      setError(requestError instanceof ApiError || requestError instanceof Error ? requestError.message : imageErrorMessage(requestError));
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
    const shortId = deliveryOrder.id.slice(0, 8).toUpperCase();
    setBusyId(`deliver-${deliveryOrder.id}`);
    setError('');
    try {
      const proofImageUrl = await fileToDataUrl(deliveryFile);
      let location: Record<string, number | null> | undefined;
      try {
        const position = await currentPosition();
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
      await api(`/rider/orders/${deliveryOrder.id}/deliver`, {
        method: 'POST',
        body: JSON.stringify({ proofImageUrl, recipientName: recipientName.trim() || undefined, note: deliveryNote.trim() || undefined, location }),
      });
      setDeliveryOrder(null);
      setDeliveryFile(null);
      setRecipientName('');
      setDeliveryNote('');
      setNotice(`Order ${shortId} delivered. Your earnings were added to your unpaid balance.`);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : imageErrorMessage(requestError));
      // The order may have changed (for example, operations closed it), so close the stale form.
      if (requestError instanceof ApiError && (requestError.status === 404 || requestError.status === 409)) setDeliveryOrder(null);
    } finally {
      setBusyId('');
      await loadDashboard().catch(() => undefined);
    }
  }

  const profile = dashboard?.profile;
  const hasActiveDelivery = Boolean(dashboard?.activeOrders.length);
  const verificationPrerequisiteError = riderVerificationPrerequisiteError(profile);
  const riderLocation = profile && typeof profile.currentLatitude === 'number' && typeof profile.currentLongitude === 'number'
    ? { latitude: profile.currentLatitude, longitude: profile.currentLongitude }
    : null;
  const distanceToRestaurant = (order: RiderOrder) => {
    const location = restaurantLocation(order);
    return riderLocation && location ? distanceKm(riderLocation, location) : null;
  };
  // Nearest kitchen first when the rider's location is known; otherwise the oldest ready order first.
  const availableOrders = [...(dashboard?.availableOrders || [])].sort((a, b) => {
    const distanceA = distanceToRestaurant(a);
    const distanceB = distanceToRestaurant(b);
    if (distanceA === null || distanceB === null) return 0;
    return distanceA - distanceB;
  });
  const estimatedEarning = (order: RiderOrder) => dashboard
    ? dashboard.earningPolicy.baseCents + Math.round((order.totalCents * Number(dashboard.earningPolicy.percentage)) / 100)
    : 0;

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
            <p className="mt-2 max-w-2xl text-slate-500">Go online, pick up ready orders, navigate to the kitchen and the customer, and record each delivery with a photo.</p>
          </div>
          {profile && <button
            type="button"
            disabled={Boolean(busyId) || profile.availabilityStatus === 'ON_DELIVERY'}
            className={`rounded-xl px-5 py-3 text-sm font-black text-white transition disabled:cursor-not-allowed disabled:opacity-60 ${profile.availabilityStatus === 'ONLINE' ? 'bg-slate-800 hover:bg-slate-900' : 'bg-brand hover:bg-emerald-800'}`}
            onClick={() => void setAvailability(profile.availabilityStatus === 'ONLINE' ? 'OFFLINE' : 'ONLINE')}
          >
            {busyId === 'location' ? 'Getting your location…' : profile.availabilityStatus === 'ON_DELIVERY' ? 'Delivery in progress' : profile.availabilityStatus === 'ONLINE' ? 'Go offline' : 'Go online'}
          </button>}
        </div>
        {error && <p className="mt-5 rounded-2xl bg-red-50 p-4 text-sm font-medium text-red-700" role="alert">{error}</p>}
        {notice && <p className="mt-5 rounded-2xl bg-emerald-50 p-4 text-sm font-medium text-emerald-800" role="status">{notice}</p>}
        {refreshError && dashboard && <p className="mt-5 rounded-2xl bg-amber-50 p-4 text-sm font-medium text-amber-900" role="alert">Could not refresh ({refreshError}). Showing the last update; retrying automatically.</p>}

        {!dashboard ? (error ? <button type="button" className="mt-8 rounded-xl border border-brand px-4 py-2 text-sm font-bold text-brand" onClick={loadInitial}>Try again</button> : <p className="mt-8 text-slate-500">Loading rider operations…</p>) : <>
          {/* Two columns on phones, so the dispatch list is not pushed far down the screen. */}
          <section className="mt-6 grid grid-cols-2 gap-3 sm:mt-8 sm:gap-4 xl:grid-cols-4">
            <StatusMetric label="Verification" value={riderStatusLabel(profile!.verificationStatus)} style={riderStatusStyle(profile!.verificationStatus)} detail={profile!.verificationNote || 'Approval is required before dispatch.'} />
            <StatusMetric label="Availability" value={riderStatusLabel(profile!.availabilityStatus)} style={riderStatusStyle(profile!.availabilityStatus)} detail={profile!.currentLocationAt ? `Location updated ${new Date(profile!.currentLocationAt).toLocaleTimeString('en-MY', { hour: 'numeric', minute: '2-digit' })}` : 'Location has not been shared yet.'} />
            <StatusMetric label="Today’s earnings" value={formatMoney(dashboard.earnings.todayGrossCents)} style="bg-brand/10 text-brand" detail={`${dashboard.earnings.todayTripCount} completed trip${dashboard.earnings.todayTripCount === 1 ? '' : 's'}`} />
            <StatusMetric label="Unpaid earnings" value={formatMoney(dashboard.earnings.pendingCents)} style="bg-amber-100 text-amber-800" detail={`Base ${formatMoney(dashboard.earningPolicy.baseCents)} + ${dashboard.earningPolicy.percentage}% of each order total`} />
          </section>

          <nav className="mt-8 flex flex-wrap gap-2 border-b border-slate-200 pb-4" aria-label="Rider workspace sections">
            {([
              ['DISPATCH', 'Dispatch'],
              ['ONBOARDING', 'Profile & verification'],
              ['EARNINGS', 'Earnings & trips'],
            ] as const).map(([value, label]) => <button
              key={value}
              type="button"
              aria-current={tab === value ? 'page' : undefined}
              onClick={() => setTab(value)}
              className={`rounded-full px-4 py-2 text-sm font-bold transition ${tab === value ? 'bg-ink text-white' : 'bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50'}`}
            >{label}{value === 'DISPATCH' && dashboard.availableOrders.length > 0 ? ` (${dashboard.availableOrders.length})` : ''}</button>)}
          </nav>

          {tab === 'DISPATCH' && <>
            {dashboard.availabilityReason && <div className="mt-6 rounded-2xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900">
              <p className="font-black">{profile!.availabilityStatus === 'ON_DELIVERY' ? 'Delivery in progress' : 'Dispatch is currently paused'}</p>
              <p className="mt-1">{dashboard.availabilityReason}</p>
              {profile!.verificationStatus !== 'APPROVED' && <button type="button" className="mt-3 font-bold underline" onClick={() => setTab('ONBOARDING')}>Open verification</button>}
            </div>}
            <div className="mt-8 flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-xl font-black">Your delivery</h2>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-bold hover:bg-slate-50 disabled:opacity-60" disabled={Boolean(busyId)} onClick={() => void loadDashboard().then(() => setNotice('Dispatch refreshed.')).catch((requestError) => setError(requestError instanceof Error ? requestError.message : 'Unable to refresh.'))}>Refresh</button>
                <button type="button" className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-bold hover:bg-slate-50 disabled:opacity-60" disabled={Boolean(busyId)} onClick={() => void updateLocation()}>{busyId === 'location' ? 'Locating…' : 'Update my location'}</button>
              </div>
            </div>
            {lastUpdated && <p className="mt-1 text-xs font-semibold text-slate-400" aria-live="polite">Updated {lastUpdated.toLocaleTimeString('en-MY', { hour: 'numeric', minute: '2-digit', second: '2-digit' })} · refreshes automatically</p>}
            {dashboard.activeOrders.length === 0 ? <p className="mt-4 rounded-2xl border border-dashed border-slate-300 bg-white px-5 py-8 text-slate-500">No delivery is in progress. When you are approved and online, ready orders appear below.</p> : dashboard.activeOrders.map((order) => (
              <RiderOrderCard
                key={order.id}
                order={order}
                active
                actionLabel={busyId === `deliver-${order.id}` ? 'Completing delivery…' : 'Record delivery proof'}
                actionDisabled={Boolean(busyId)}
                onAction={() => { setDeliveryOrder(order); setDeliveryFile(null); setDeliveryNote(''); setRecipientName(order.deliveryAddress?.recipientName || ''); }}
                onRelease={() => { setReleaseOrder(order); setReleaseReason(''); }}
              />
            ))}

            <section className="mt-10">
              <h2 className="text-xl font-black">Ready for pickup</h2>
              <p className="mt-1 text-sm text-slate-500">{riderLocation ? 'Nearest restaurants first. ' : ''}Customer details appear after you accept. New orders appear automatically.</p>
              {availableOrders.length === 0 ? <p className="mt-4 rounded-2xl border border-dashed border-slate-300 bg-white px-5 py-8 text-slate-500">No ready orders are available right now.</p> : availableOrders.map((order) => (
                <RiderOrderCard
                  key={order.id}
                  order={order}
                  distance={distanceToRestaurant(order)}
                  estimatedEarningCents={estimatedEarning(order)}
                  actionLabel={busyId.includes(order.id) ? 'Accepting…' : hasActiveDelivery ? 'Finish current delivery first' : 'Accept and pick up'}
                  actionDisabled={Boolean(busyId) || hasActiveDelivery}
                  onAction={() => void acceptPickup(order)}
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
              <p className="mt-3 text-sm leading-6 text-slate-600">Upload a national ID, driving licence, vehicle registration, and insurance. The licence, registration, and insurance need an expiry date that has not passed. Operations reviews the full set before you can go online.</p>
              {profile!.verificationNote && <p className="mt-4 rounded-xl bg-slate-100 p-3 text-sm text-slate-700"><span className="font-bold">Operations note:</span> {profile!.verificationNote}</p>}
              {verificationPrerequisiteError && <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"><p className="font-bold">Complete your application profile</p><p className="mt-1 leading-6">{verificationPrerequisiteError}</p></div>}
              <div className="mt-5 space-y-2">
                {dashboard.documents.length === 0 ? <p className="text-sm text-slate-500">No documents submitted yet.</p> : dashboard.documents.map((document) => <div key={document.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 px-4 py-3 text-sm"><div><span className="font-semibold">{riderStatusLabel(document.documentType)}</span><span className={`ml-3 rounded-full px-2.5 py-1 text-xs font-bold ${riderStatusStyle(document.status)}`}>{riderStatusLabel(document.status)}</span></div><button type="button" disabled={Boolean(busyId)} className="text-xs font-bold text-red-700 hover:underline disabled:opacity-60" onClick={() => void removeVerificationDocument(document)}>Remove</button></div>)}
              </div>
              <form className="mt-5 space-y-3 border-t border-slate-100 pt-5" onSubmit={(event) => void submitVerification(event)}>
                <label className="block text-sm font-bold text-slate-700">Document type<select className="field mt-1 w-full" value={verificationType} onChange={(event) => setVerificationType(event.target.value as RiderDocument['documentType'])}><option value="NATIONAL_ID">National ID</option><option value="DRIVING_LICENSE">Driving licence</option><option value="VEHICLE_REGISTRATION">Vehicle registration</option><option value="INSURANCE">Insurance</option></select></label>
                <label className="block text-sm font-bold text-slate-700">Expiry date{verificationType !== 'NATIONAL_ID' && <span className="text-red-700"> *</span>}<input className="field mt-1 w-full" type="date" required={verificationType !== 'NATIONAL_ID'} value={verificationExpiry} onChange={(event) => setVerificationExpiry(event.target.value)} /></label>
                <label className="block text-sm font-bold text-slate-700">Document image<input key={verificationInputKey} required accept="image/png,image/jpeg,image/webp" type="file" className="mt-1 block w-full text-sm text-slate-600" onChange={(event) => setVerificationFile(event.target.files?.[0] || null)} /><span className="mt-1 block text-xs font-normal text-slate-400">A clear phone photo works; large photos are resized before upload.</span></label>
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
            <div className="grid gap-4 md:grid-cols-3"><StatusMetric label="This week" value={formatMoney(dashboard.earnings.weekGrossCents)} style="bg-brand/10 text-brand" detail="Completed delivery earnings (Malaysia time)" /><StatusMetric label="Unpaid earnings" value={formatMoney(dashboard.earnings.pendingCents)} style="bg-amber-100 text-amber-800" detail="Pending or approved, not paid yet" /><StatusMetric label="Daily trips" value={String(dashboard.earnings.todayTripCount)} style="bg-sky-100 text-sky-800" detail="Completed today" /></div>
            <div className="grid gap-6 xl:grid-cols-2">
              <article className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-slate-200"><p className="text-sm font-bold uppercase tracking-[.15em] text-brand">Earnings ledger</p><h2 className="mt-1 text-xl font-black">Recent completed deliveries</h2><div className="mt-5 space-y-3">{(dashboard.recentEarnings || []).length === 0 ? <p className="text-sm text-slate-500">Completed deliveries will appear here with their payout status.</p> : (dashboard.recentEarnings || []).map((earning) => <div key={earning.id} className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 p-4"><div><p className="font-bold">{earning.restaurantName || 'Restaurant order'}</p><p className="mt-1 text-xs text-slate-500">Order {earning.orderId.slice(0, 8).toUpperCase()} · {new Date(earning.earnedAt).toLocaleDateString('en-MY', { day: 'numeric', month: 'short' })}</p></div><div className="text-right"><p className="font-black text-brand">{formatMoney(earning.grossCents)}</p><span className={`mt-1 inline-block rounded-full px-2 py-1 text-[11px] font-black ${payoutStatusStyle(earning.payoutStatus)}`}>{riderStatusLabel(earning.payoutStatus)}</span></div></div>)}</div></article>
              <article className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-slate-200"><p className="text-sm font-bold uppercase tracking-[.15em] text-brand">Daily trips</p><h2 className="mt-1 text-xl font-black">Last seven days</h2><div className="mt-5 space-y-3">{dashboard.trips.length === 0 ? <p className="text-sm text-slate-500">Your daily trip history will appear after the first delivery.</p> : dashboard.trips.map((trip) => <div key={trip.date} className="flex items-center justify-between rounded-xl border border-slate-200 p-4"><div><p className="font-bold">{new Date(`${trip.date}T00:00:00`).toLocaleDateString('en-MY', { weekday: 'short', day: 'numeric', month: 'short' })}</p><p className="mt-1 text-xs text-slate-500">{trip.tripCount} completed trip{trip.tripCount === 1 ? '' : 's'}</p></div><p className="font-black text-brand">{formatMoney(trip.grossCents)}</p></div>)}</div></article>
            </div>
          </section>}
        </>}
      </main>
      {deliveryOrder && (
        <Modal title="Complete order" eyebrow="Delivery proof" onClose={() => { if (busyId !== `deliver-${deliveryOrder.id}`) setDeliveryOrder(null); }}>
          <form className="space-y-4" onSubmit={(event) => void submitDelivery(event)}>
            <p className="text-sm text-slate-500">Order {deliveryOrder.id.slice(0, 8).toUpperCase()} needs a delivery photo before it can be completed.{deliveryOrder.paymentMethod === 'CASH' ? ` Collect ${formatMoney(deliveryOrder.totalCents)} in cash.` : ''}</p>
            <label className="block text-sm font-bold text-slate-700">Delivery photo *
              {/* capture opens the rear camera on phones; the photo is resized before upload. */}
              <input required accept="image/png,image/jpeg,image/webp" capture="environment" type="file" className="mt-1 block w-full text-sm text-slate-600" onChange={(event) => setDeliveryFile(event.target.files?.[0] || null)} />
            </label>
            <label className="block text-sm font-bold text-slate-700">Received by
              <input className="field mt-1 w-full" minLength={2} maxLength={100} value={recipientName} onChange={(event) => setRecipientName(event.target.value)} placeholder="Customer or recipient name" />
            </label>
            <label className="block text-sm font-bold text-slate-700">Delivery note (optional)
              <textarea className="field mt-1 min-h-24 w-full" maxLength={500} value={deliveryNote} onChange={(event) => setDeliveryNote(event.target.value)} placeholder="Safe-drop detail, handover note, or exception" />
            </label>
            <div className="flex flex-col-reverse gap-3 border-t border-slate-100 pt-5 sm:flex-row sm:justify-end">
              <button type="button" className="rounded-xl px-4 py-3 text-sm font-bold text-slate-600 hover:bg-slate-100 disabled:opacity-50" disabled={busyId === `deliver-${deliveryOrder.id}`} onClick={() => setDeliveryOrder(null)}>Cancel</button>
              <button type="submit" disabled={busyId === `deliver-${deliveryOrder.id}` || !deliveryFile} className="rounded-xl bg-brand px-4 py-3 text-sm font-bold text-white disabled:opacity-60">{busyId === `deliver-${deliveryOrder.id}` ? 'Recording…' : 'Record proof & complete'}</button>
            </div>
          </form>
        </Modal>
      )}
      {releaseOrder && (
        <Modal title="Release this delivery?" eyebrow={`Order ${releaseOrder.id.slice(0, 8).toUpperCase()}`} onClose={() => { if (!busyId) setReleaseOrder(null); }}>
          <form className="space-y-4" onSubmit={(event) => void releaseDelivery(event)}>
            <p className="text-sm text-slate-600">The order goes back to the ready queue for another rider, and you go back online. Only release it if you have not collected the food, or after returning it to {releaseOrder.restaurantName}.</p>
            <label className="block text-sm font-bold text-slate-700">Reason for operations
              <textarea className="field mt-1 min-h-20 w-full" required minLength={3} maxLength={300} value={releaseReason} onChange={(event) => setReleaseReason(event.target.value)} placeholder="For example: bike breakdown, accepted by mistake" />
            </label>
            <div className="flex flex-col-reverse gap-3 border-t border-slate-100 pt-5 sm:flex-row sm:justify-end">
              <button type="button" className="rounded-xl px-4 py-3 text-sm font-bold text-slate-600 hover:bg-slate-100" disabled={Boolean(busyId)} onClick={() => setReleaseOrder(null)}>Keep delivery</button>
              <button type="submit" className="rounded-xl bg-red-600 px-4 py-3 text-sm font-bold text-white hover:bg-red-700 disabled:opacity-60" disabled={Boolean(busyId) || releaseReason.trim().length < 3}>{busyId === `/rider/orders/${releaseOrder.id}/release` ? 'Releasing…' : 'Release delivery'}</button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}


function RiderOrderCard({
  order,
  actionLabel,
  actionDisabled,
  onAction,
  active = false,
  onRelease,
  distance,
  estimatedEarningCents,
}: {
  order: RiderOrder;
  actionLabel: string;
  actionDisabled: boolean;
  onAction: () => void;
  active?: boolean;
  onRelease?: () => void;
  distance?: number | null;
  estimatedEarningCents?: number;
}) {
  const kitchen = restaurantLocation(order);
  const toRestaurant = directionsUrl({ ...kitchen, address: [order.restaurantAddress, order.restaurantCity].filter(Boolean).join(', ') });
  const toCustomer = active && order.deliveryAddress
    ? directionsUrl({ latitude: order.deliveryAddress.latitude, longitude: order.deliveryAddress.longitude, address: formatDeliveryAddress(order.deliveryAddress) })
    : null;
  const itemCount = (order.items || []).reduce((sum, item) => sum + item.quantity, 0);
  return (
    <article className={`mt-4 rounded-3xl bg-white p-5 shadow-sm ring-1 sm:p-6 ${active ? 'ring-2 ring-brand' : 'ring-slate-200'}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">{order.restaurantName}</p>
          <h3 className="mt-1 text-lg font-black">Order {order.id.slice(0, 8).toUpperCase()}</h3>
          <p className="mt-1 text-sm text-slate-500">{[order.restaurantAddress, order.restaurantCity].filter(Boolean).join(', ') || 'Restaurant address not published'}</p>
          {!active && <p className="mt-1 text-xs font-semibold text-slate-400">Ready {timeAgo(order.updatedAt)}{typeof distance === 'number' ? ` · ${distance < 1 ? `${Math.round(distance * 1000)} m` : `${distance.toFixed(1)} km`} from you` : ''}</p>}
        </div>
        <div className="sm:text-right">
          {estimatedEarningCents !== undefined && <p className="text-lg font-black text-brand">Earn ~{formatMoney(estimatedEarningCents)}</p>}
          <p className={estimatedEarningCents !== undefined ? 'text-sm font-semibold text-slate-500' : 'text-lg font-black text-brand'}>Order {formatMoney(order.totalCents)}</p>
        </div>
      </div>
      <p className="mt-2 text-sm font-semibold text-slate-600">Payment: {paymentMethodLabel(order.paymentMethod)}{order.paymentMethod === 'CASH' ? ` · collect ${formatMoney(order.totalCents)} from the customer` : ' · already paid'}</p>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        {order.customerName
          ? <p className="text-sm text-slate-600"><span className="font-bold text-ink">Customer.</span> {order.customerName}{order.customerPhone ? <> · <a className="font-semibold text-brand underline" href={phoneHref(order.customerPhone)}>{order.customerPhone}</a></> : ''}</p>
          : <p className="text-sm text-slate-500">Customer details appear after you accept the pickup.</p>}
        <p className="text-sm text-slate-600"><span className="font-bold text-ink">{order.customerName ? 'Deliver to.' : 'Delivery area.'}</span> {order.deliveryAddress?.recipientName ? `${order.deliveryAddress.recipientName} · ` : ''}{formatDeliveryAddress(order.deliveryAddress)}</p>
      </div>
      <p className="mt-4 text-xs font-bold uppercase tracking-wider text-slate-400">{itemCount} item{itemCount === 1 ? '' : 's'}</p>
      <ul className="mt-1 space-y-1 text-sm text-slate-600">
        {(order.items || []).map((item, index) => (
          <li key={`${order.id}-${item.itemName}-${index}`}>{item.quantity} × {item.itemName}</li>
        ))}
      </ul>
      {active && (
        <div className="mt-5 grid gap-2 sm:grid-cols-2">
          {toRestaurant && <a className="rounded-xl border border-sage bg-sage/20 px-4 py-3 text-center font-bold text-ink transition hover:bg-sage" href={toRestaurant} target="_blank" rel="noopener noreferrer">Navigate to restaurant</a>}
          {toCustomer && <a className="rounded-xl border border-sage bg-sage/20 px-4 py-3 text-center font-bold text-ink transition hover:bg-sage" href={toCustomer} target="_blank" rel="noopener noreferrer">Navigate to customer</a>}
          {order.restaurantPhone && <a className="rounded-xl border border-slate-200 px-4 py-3 text-center text-sm font-bold text-slate-700 transition hover:bg-slate-50" href={phoneHref(order.restaurantPhone)}>Call restaurant</a>}
          {order.customerPhone && <a className="rounded-xl border border-slate-200 px-4 py-3 text-center text-sm font-bold text-slate-700 transition hover:bg-slate-50" href={phoneHref(order.customerPhone)}>Call customer</a>}
        </div>
      )}
      <div className="mt-3 grid gap-3">
        <button
          type="button"
          className="rounded-xl bg-brand px-4 py-3 font-bold text-white transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50"
          disabled={actionDisabled}
          onClick={onAction}
        >
          {actionLabel}
        </button>
        {active && onRelease && <button type="button" className="text-sm font-bold text-red-700 hover:underline disabled:opacity-50" disabled={actionDisabled} onClick={onRelease}>Can’t complete this delivery?</button>}
      </div>
    </article>
  );
}
