import { useEffect, useState, type FormEvent } from 'react';
import { api } from './api';
import { type CustomerUser, days, type DeliveryAddress, formatMoney, formatDeliveryAddress, paymentMethodLabel, type RiderVehicle, type RiderProfile, type RiderDocument, riderStatusStyle, riderStatusLabel, Brand, StatusMetric } from './shared';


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
  const [verificationType, setVerificationType] = useState<RiderDocument['documentType']>('NATIONAL_ID');
  const [verificationExpiry, setVerificationExpiry] = useState('');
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
      setNotice(response.message);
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
              <p className="mt-3 text-sm leading-6 text-slate-600">Upload a national ID, driving licence, vehicle registration, and insurance. The licence, registration, and insurance need an expiry date that has not passed. Operations reviews the full set before you can go online.</p>
              {profile!.verificationNote && <p className="mt-4 rounded-xl bg-slate-100 p-3 text-sm text-slate-700"><span className="font-bold">Operations note:</span> {profile!.verificationNote}</p>}
              {verificationPrerequisiteError && <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"><p className="font-bold">Complete your application profile</p><p className="mt-1 leading-6">{verificationPrerequisiteError}</p></div>}
              <div className="mt-5 space-y-2">
                {dashboard.documents.length === 0 ? <p className="text-sm text-slate-500">No documents submitted yet.</p> : dashboard.documents.map((document) => <div key={document.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 px-4 py-3 text-sm"><div><span className="font-semibold">{riderStatusLabel(document.documentType)}</span><span className={`ml-3 rounded-full px-2.5 py-1 text-xs font-bold ${riderStatusStyle(document.status)}`}>{riderStatusLabel(document.status)}</span></div><button type="button" disabled={Boolean(busyId)} className="text-xs font-bold text-red-700 hover:underline disabled:opacity-60" onClick={() => void removeVerificationDocument(document)}>Remove</button></div>)}
              </div>
              <form className="mt-5 space-y-3 border-t border-slate-100 pt-5" onSubmit={(event) => void submitVerification(event)}>
                <label className="block text-sm font-bold text-slate-700">Document type<select className="field mt-1 w-full" value={verificationType} onChange={(event) => setVerificationType(event.target.value as RiderDocument['documentType'])}><option value="NATIONAL_ID">National ID</option><option value="DRIVING_LICENSE">Driving licence</option><option value="VEHICLE_REGISTRATION">Vehicle registration</option><option value="INSURANCE">Insurance</option></select></label>
                <label className="block text-sm font-bold text-slate-700">Expiry date{verificationType !== 'NATIONAL_ID' && <span className="text-red-700"> *</span>}<input className="field mt-1 w-full" type="date" required={verificationType !== 'NATIONAL_ID'} value={verificationExpiry} onChange={(event) => setVerificationExpiry(event.target.value)} /></label>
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
