import { Component, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api } from './api';
import { disputeStatusNote, paymentStatusNote } from './shared';
import { ReviewForm, reviewTargetLabel, type ReviewTarget } from './reviewForm';
import {
  addMapPin,
  clearMapPin,
  geocodeMalaysiaQuery,
  GOOGLE_MAPS_AUTH_FAILURE_EVENT,
  googleMapsApiKey,
  googleMapsMapId,
  loadGoogleMaps,
  locationFromPlace,
  reverseGeocodeLocation,
  type GoogleMapsApi,
  type GooglePlace,
  type MapPin,
  type MapsLatLngLiteral,
} from './googleMaps';

type Address = {
  id: string;
  label: string;
  recipient_name: string;
  phone: string;
  line1: string;
  line2: string | null;
  city: string;
  state: string | null;
  postal_code: string;
  country: string;
  is_default: boolean;
  latitude: number | null;
  longitude: number | null;
};

type Restaurant = {
  id: string; name: string; description?: string | null; cuisine: string; cuisineCategories?: string[]; businessHours?: Record<string, { open: string; close: string; closed?: boolean }>;
  city: string; isFavorite: boolean; logoUrl?: string | null; bannerUrl?: string | null;
  status?: 'OPEN' | 'BUSY' | 'CLOSED'; deliveryRadiusKm?: number; minimumOrderCents?: number;
  reviewSummary?: { averageRating: number | null; reviewCount: number };
};

type PublicMenuOption = { id: string; name: string; priceCents: number };
type PublicChoiceGroup = { id: string; name: string; minSelections: number; maxSelections: number; isRequired: boolean; options: PublicMenuOption[] };
type PublicMenuItem = {
  id: string; name: string; description?: string | null; imageUrl?: string | null; basePriceCents: number; currentPriceCents: number;
  preparationTimeMinutes: number; discountType?: 'PERCENTAGE' | 'FIXED_AMOUNT' | null; discountValue?: number | null;
  variations: PublicChoiceGroup[]; addOnGroups: PublicChoiceGroup[];
};
type PublicMenuCategory = { id: string; name: string; description?: string | null; items: PublicMenuItem[] };
type PublicRestaurantReview = {
  id: string;
  rating: number;
  comment: string | null;
  createdAt: string;
  reviewerName: string;
};
type RestaurantMenu = { restaurant: Restaurant; categories: PublicMenuCategory[]; reviews?: PublicRestaurantReview[] };
type CartLine = { key: string; item: PublicMenuItem; quantity: number; variationOptionIds: string[]; addOnIds: string[] };
type OrderPaymentMethod = 'CASH' | 'STRIPE';

type Order = {
  id: string;
  status: string;
  paymentMethod?: OrderPaymentMethod;
  paymentStatus?: 'UNPAID' | 'PAID' | 'NOT_REQUIRED' | 'REFUND_PENDING' | 'REFUNDED' | 'PARTIALLY_REFUNDED';
  disputeStatus?: string | null;
  paidAt?: string | null;
  totalCents: number;
  discountCents?: number;
  couponCode?: string | null;
  createdAt: string;
  updatedAt?: string;
  restaurantId: string | null;
  restaurantName: string | null;
  riderName?: string | null;
  riderUserId?: string | null;
  reviewed: boolean;
  restaurantReviewed?: boolean;
  riderReviewed?: boolean;
  canReviewRestaurant?: boolean;
  canReviewRider?: boolean;
};

type Review = {
  id: string;
  rating: number;
  comment: string | null;
  createdAt: string;
  restaurantName: string | null;
  target?: ReviewTarget;
  targetName?: string | null;
};

type LedgerEntry = { points: number; reason: string; orderId: string | null; createdAt: string };
type LoyaltyReward = { code: string; thresholdPoints: number; valueCents: number; issuedAt: string };
type LoyaltyData = { points: number; ledger: LedgerEntry[]; rewards: LoyaltyReward[] };

const ringgit = new Intl.NumberFormat('ms-MY', { style: 'currency', currency: 'MYR' });

function formatMoney(cents: number) {
  return ringgit.format(cents / 100);
}

function formatDate(value: string) {
  return new Date(value).toLocaleDateString('en-MY', { day: 'numeric', month: 'short', year: 'numeric' });
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}

function restaurantCuisine(restaurant: Restaurant) {
  return restaurant.cuisineCategories?.length ? restaurant.cuisineCategories.join(' · ') : restaurant.cuisine;
}

function RestaurantHours({ hours }: { hours?: Restaurant['businessHours'] }) {
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  if (!hours || !Object.keys(hours).length) return <p className="text-sm text-slate-500">Business hours not published.</p>;
  return <div className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">{days.map((day) => {
    const schedule = hours[day];
    return <div key={day} className="flex justify-between gap-4"><span className="font-semibold text-slate-600">{day.slice(0, 3)}</span><span className="text-slate-500">{!schedule || schedule.closed ? 'Closed' : `${schedule.open} – ${schedule.close}`}</span></div>;
  })}</div>;
}

function PanelShell({ title, subtitle, children }: { title: string; subtitle: string; children: ReactNode }) {
  return (
    <div className="rounded-2xl bg-white p-6 shadow-sm">
      <h2 className="text-2xl font-black">{title}</h2>
      <p className="mt-1 text-sm text-slate-500">{subtitle}</p>
      <div className="mt-6">{children}</div>
    </div>
  );
}

function EmptyState({ children }: { children: ReactNode }) {
  return <p className="rounded-xl bg-cream p-5 text-slate-500">{children}</p>;
}

function InlineError({ message }: { message: string }) {
  return message ? <p className="mb-4 rounded-lg bg-red-50 p-3 text-sm text-red-700">{message}</p> : null;
}

function Stars({ rating }: { rating: number }) {
  return (
    <span className="text-amber-500" aria-label={`${rating} out of 5 stars`}>
      {'★'.repeat(rating)}
      <span className="text-slate-300">{'★'.repeat(5 - rating)}</span>
    </span>
  );
}

/* ---------------------------------- Addresses ---------------------------------- */

const emptyAddressForm = {
  label: '',
  recipientName: '',
  phone: '',
  line1: '',
  line2: '',
  city: '',
  state: '',
  postalCode: '',
  country: 'Malaysia',
  isDefault: false,
};

const defaultMapCenter: MapsLatLngLiteral = { lat: 3.139, lng: 101.6869 };

function placeComponent(place: GooglePlace, type: string) {
  return place.address_components?.find((component) => component.types.includes(type))?.long_name || '';
}

function addressSearchText(address: Address) {
  return [address.line1, address.line2, address.postal_code, address.city, address.state, address.country]
    .filter(Boolean)
    .join(', ');
}

function storedAddressLocation(address: Address): MapsLatLngLiteral | null {
  if (typeof address.latitude !== 'number' || typeof address.longitude !== 'number') return null;
  return { lat: address.latitude, lng: address.longitude };
}

function GoogleAddressField({
  value,
  onChange,
  onPlaceSelected,
  autoFocus = false,
  required = true,
  compact = false,
}: {
  value: string;
  onChange: (value: string) => void;
  onPlaceSelected: (place: GooglePlace) => void;
  autoFocus?: boolean;
  required?: boolean;
  compact?: boolean;
}) {
  const inputId = compact ? 'delivery-map-place-search' : 'delivery-address-place-search';
  const helpId = `${inputId}-help`;
  const placeSelectedRef = useRef(onPlaceSelected);
  const [status, setStatus] = useState<'loading' | 'ready' | 'searching' | 'not-found' | 'service-error' | 'unavailable'>('loading');

  useEffect(() => {
    placeSelectedRef.current = onPlaceSelected;
  }, [onPlaceSelected]);

  useEffect(() => {
    let active = true;
    loadGoogleMaps()
      .then(() => {
        if (active) setStatus('ready');
      })
      .catch(() => {
        if (active) setStatus('unavailable');
      });
    return () => {
      active = false;
    };
  }, []);

  function searchTypedAddress() {
    const query = value.trim();
    if (query.length < 2) {
      setStatus('not-found');
      return;
    }
    setStatus('searching');
    geocodeMalaysiaQuery(query)
      .then((place) => {
        placeSelectedRef.current(place);
        setStatus('ready');
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message.toLowerCase() : '';
        if (message.includes('denied') || message.includes('not authorized') || message.includes('request denied') || message.includes('geocoding api') || message.includes('geocoding key')) setStatus('service-error');
        else if (message.includes('not configured') || message.includes('could not load') || message.includes('rejected')) setStatus('unavailable');
        else setStatus('not-found');
      });
  }

  const helpText = status === 'ready'
    ? 'Type a place name such as KLCC or Pavilion, then press Enter.'
    : status === 'loading'
      ? 'Loading map search…'
      : status === 'searching'
        ? 'Finding that place on the map…'
        : status === 'not-found'
          ? 'We could not find that place. Try a landmark, postcode, or fuller address.'
          : status === 'service-error'
            ? 'Google could not look up that place. Confirm GOOGLE_GEOCODING_API_KEY is set and Geocoding API is enabled for that key.'
            : 'Map search is unavailable, so you can enter the address manually.';

  return (
    <div>
      <label htmlFor={inputId} className="block text-sm font-bold text-slate-700">
        <span className={compact ? 'sr-only' : 'mb-1.5 block'}>Search a place in Malaysia</span>
        <span className="flex gap-2">
          <input
            id={inputId}
            name="placeSearch"
            className={`field ${compact ? '!mb-0 bg-white' : ''}`}
            placeholder="Search a place, e.g. KLCC"
            required={required}
            minLength={2}
            autoFocus={autoFocus}
            autoComplete="street-address"
            enterKeyHint="search"
            aria-describedby={helpId}
            value={value}
            onChange={(event) => {
              setStatus('ready');
              onChange(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              searchTypedAddress();
            }}
          />
          <button
            type="button"
            className={`${compact ? '!mb-0' : 'mb-3'} shrink-0 rounded-xl bg-brand px-4 py-2 text-sm font-bold text-white transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-60`}
            disabled={status === 'searching' || status === 'unavailable'}
            onClick={searchTypedAddress}
          >
            {status === 'searching' ? 'Finding…' : 'Find'}
          </button>
        </span>
      </label>
      <p id={helpId} className={`${compact ? 'mt-2' : '-mt-1 mb-4'} text-xs ${status === 'not-found' || status === 'service-error' || status === 'unavailable' ? 'font-semibold text-red-700' : 'text-slate-500'}`} role="status">
        {helpText}
      </p>
    </div>
  );
}

function DeliveryMapFallback({
  onAddAddress,
  isConfigured,
  embedded = false,
  detail = '',
}: {
  onAddAddress: () => void;
  isConfigured: boolean;
  embedded?: boolean;
  detail?: string;
}) {
  return (
    <section className={`flex min-h-[31rem] flex-col overflow-hidden bg-cream ${embedded ? 'border-b border-sage xl:border-b-0 xl:border-r' : 'rounded-3xl border border-sage shadow-sm'}`}>
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
        <div>
          <p className="font-black text-ink">Delivery map</p>
          <p className="text-xs text-slate-500">Your saved locations are still available below.</p>
        </div>
        <span className="rounded-full bg-white px-3 py-1 text-xs font-bold uppercase tracking-wider text-brand">Addresses</span>
      </div>
      <div className="grid flex-1 place-items-center bg-slate-100 px-5 py-8 text-center">
        <div>
          <p className="font-bold text-slate-700">Map temporarily unavailable</p>
          <p className="mx-auto mt-1 max-w-sm text-xs text-slate-500">
            {detail || (isConfigured
              ? 'You can keep managing delivery locations while the map reconnects.'
              : 'Add VITE_GOOGLE_MAPS_API_KEY to enable the Google Maps delivery view.')}
          </p>
          <button type="button" className="mt-4 text-sm font-bold text-brand hover:underline" onClick={onAddAddress}>
            Add a delivery address manually
          </button>
        </div>
      </div>
    </section>
  );
}

class DeliveryMapBoundary extends Component<{
  children: ReactNode;
  onAddAddress: () => void;
  embedded?: boolean;
}, { hasError: boolean }> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  render() {
    return this.state.hasError
      ? <DeliveryMapFallback onAddAddress={this.props.onAddAddress} isConfigured={Boolean(googleMapsApiKey())} embedded={this.props.embedded} />
      : this.props.children;
  }
}

function AddressMap({
  addresses,
  selectedLocation,
  focusedAddressId,
  onAddAddress,
  onMapAddressSelected,
}: {
  addresses: Address[];
  selectedLocation: MapsLatLngLiteral | null;
  focusedAddressId: string | null;
  onAddAddress: () => void;
  onMapAddressSelected: (place: GooglePlace | undefined, location: MapsLatLngLiteral) => void;
}) {
  const mapElementRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<InstanceType<GoogleMapsApi['maps']['Map']> | null>(null);
  const markersRef = useRef<MapPin[]>([]);
  const mapClickListenerRef = useRef<{ remove: () => void } | null>(null);
  const addressSelectedRef = useRef(onMapAddressSelected);
  const [googleMaps, setGoogleMaps] = useState<GoogleMapsApi | null>(null);
  const [mapError, setMapError] = useState('');

  useEffect(() => {
    addressSelectedRef.current = onMapAddressSelected;
  }, [onMapAddressSelected]);

  useEffect(() => {
    const handleAuthenticationFailure = () => {
      setMapError('Google Maps rejected this browser key. Enable Maps JavaScript API, billing, and this website URL in Google Cloud.');
    };
    window.addEventListener(GOOGLE_MAPS_AUTH_FAILURE_EVENT, handleAuthenticationFailure);
    return () => window.removeEventListener(GOOGLE_MAPS_AUTH_FAILURE_EVENT, handleAuthenticationFailure);
  }, []);

  useEffect(() => {
    let active = true;
    loadGoogleMaps()
      .then((loadedMaps) => {
        if (active) setGoogleMaps(loadedMaps);
      })
      .catch((error: unknown) => {
        if (active) setMapError(errorMessage(error));
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!googleMaps || !mapElementRef.current || mapRef.current || mapError) return;
    try {
      mapRef.current = new googleMaps.maps.Map(mapElementRef.current, {
        center: defaultMapCenter,
        zoom: 12,
        mapId: googleMapsMapId(),
        mapTypeId: 'hybrid',
        mapTypeControl: false,
        streetViewControl: false,
        fullscreenControl: true,
      });
    } catch (error) {
      setMapError(errorMessage(error));
    }
  }, [googleMaps, mapError]);

  useEffect(() => {
    const map = mapRef.current;
    if (!googleMaps || !map || mapError || mapClickListenerRef.current) return;
    let active = true;

    try {
      mapClickListenerRef.current = map.addListener('click', (event) => {
        const latLng = event.latLng;
        if (!latLng) return;
        const location = { lat: latLng.lat(), lng: latLng.lng() };
        reverseGeocodeLocation(location)
          .then((place) => {
            if (active) addressSelectedRef.current(place, location);
          })
          .catch(() => {
            if (active) addressSelectedRef.current(undefined, location);
          });
      });
    } catch (error) {
      setMapError(errorMessage(error));
    }

    return () => {
      active = false;
      mapClickListenerRef.current?.remove();
      mapClickListenerRef.current = null;
    };
  }, [googleMaps, mapError]);

  useEffect(() => {
    const map = mapRef.current;
    if (!googleMaps || !map || mapError) return;
    let active = true;
    markersRef.current.forEach((marker) => {
      try {
        clearMapPin(marker);
      } catch {
        // A failed marker cleanup must never take down the address workspace.
      }
    });
    markersRef.current = [];

    if (selectedLocation) {
      markersRef.current.push(addMapPin(googleMaps, map, selectedLocation, 'Selected delivery address'));
      map.setCenter(selectedLocation);
      map.setZoom(16);
    }

    const geocode = (address: Address) => {
      const storedLocation = storedAddressLocation(address);
      if (storedLocation) return Promise.resolve(storedLocation);
      return geocodeMalaysiaQuery(addressSearchText(address))
        .then((place) => locationFromPlace(place))
        .catch(() => null);
    };

    Promise.all(addresses.map((address) => geocode(address)))
      .then((locations) => {
        if (!active) return;
        locations.forEach((location, index) => {
          if (!location) return;
          markersRef.current.push(addMapPin(googleMaps, map, location, addresses[index].label));
        });
        const focusedAddressIndex = addresses.findIndex((address) => address.id === focusedAddressId);
        const focusedLocation = focusedAddressIndex >= 0 ? locations[focusedAddressIndex] : null;
        if (selectedLocation) return;
        const center = focusedLocation || locations.find((location): location is MapsLatLngLiteral => Boolean(location));
        if (center) {
          map.setCenter(center);
          map.setZoom(focusedLocation ? 16 : 13);
        } else {
          map.setCenter(defaultMapCenter);
          map.setZoom(12);
        }
      })
      .catch((error: unknown) => {
        if (active) setMapError(errorMessage(error));
      });

    return () => {
      active = false;
    };
  }, [addresses, focusedAddressId, googleMaps, selectedLocation]);

  useEffect(() => () => {
    mapClickListenerRef.current?.remove();
    mapClickListenerRef.current = null;
    markersRef.current.forEach((marker) => {
      try {
        clearMapPin(marker);
      } catch {
        // The account page can safely unmount even if Maps has already disposed a pin.
      }
    });
    markersRef.current = [];
    mapRef.current = null;
  }, []);

  if (mapError) {
    return <DeliveryMapFallback onAddAddress={onAddAddress} isConfigured={Boolean(googleMapsApiKey())} embedded detail={mapError} />;
  }

  return (
    <section className="flex min-h-[31rem] flex-col overflow-hidden border-b border-sage bg-cream xl:border-b-0 xl:border-r">
      <div className="relative min-h-[21rem] flex-1">
        <div ref={mapElementRef} className="absolute inset-0 w-full bg-slate-200" aria-label="Delivery address map" />
        <div className="pointer-events-none absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full bg-ink/90 px-4 py-2 text-center text-xs font-bold text-white shadow-lg">
          Tap anywhere to place your delivery pin
        </div>
      </div>
    </section>
  );
}

export function AddressesPanel() {
  const [addresses, setAddresses] = useState<Address[] | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState(emptyAddressForm);
  const [selectedLocation, setSelectedLocation] = useState<MapsLatLngLiteral | null>(null);
  const [focusedAddressId, setFocusedAddressId] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api<{ addresses: Address[] }>('/addresses')
      .then((response) => {
        setAddresses(response.addresses);
        setFocusedAddressId(response.addresses.find((address) => address.is_default)?.id || response.addresses[0]?.id || null);
      })
      .catch((requestError) => setError(errorMessage(requestError)));
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setSaving(true);
    try {
      const { address } = await api<{ address: Address }>('/addresses', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          line2: form.line2 || undefined,
          state: form.state || undefined,
          ...(selectedLocation ? { latitude: selectedLocation.lat, longitude: selectedLocation.lng } : {}),
        }),
      });
      setAddresses((current) => {
        const rest = (current || []).map((item) =>
          address.is_default ? { ...item, is_default: false } : item,
        );
        return [address, ...rest].sort((a, b) => Number(b.is_default) - Number(a.is_default));
      });
      setForm(emptyAddressForm);
      setSelectedLocation(null);
      setFocusedAddressId(address.id);
      setShowForm(false);
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setSaving(false);
    }
  }

  async function remove(id: string) {
    setError('');
    try {
      await api(`/addresses/${id}`, { method: 'DELETE' });
      setAddresses((current) => (current || []).filter((item) => item.id !== id));
      if (focusedAddressId === id) setFocusedAddressId(null);
    } catch (requestError) {
      setError(errorMessage(requestError));
    }
  }

  async function makeDefault(id: string) {
    setError('');
    try {
      await api(`/addresses/${id}/default`, { method: 'PATCH' });
      setAddresses((current) =>
        (current || [])
          .map((item) => ({ ...item, is_default: item.id === id }))
          .sort((a, b) => Number(b.is_default) - Number(a.is_default)),
      );
      setFocusedAddressId(id);
    } catch (requestError) {
      setError(errorMessage(requestError));
    }
  }

  function revealAddressEditor() {
    setShowForm(true);
    window.requestAnimationFrame(() => {
      if (window.matchMedia('(max-width: 1279px)').matches) {
        formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  }

  function handlePlaceSelected(place: GooglePlace | undefined, pinLocation?: MapsLatLngLiteral) {
    const location = pinLocation || locationFromPlace(place);
    const streetNumber = place ? placeComponent(place, 'street_number') : '';
    const route = place ? placeComponent(place, 'route') : '';
    const premise = place ? placeComponent(place, 'premise') || placeComponent(place, 'point_of_interest') : '';

    setForm((current) => {
      if (!place) {
        return { ...current, line1: '', line2: '', city: '', state: '', postalCode: '', country: 'Malaysia' };
      }
      return {
        ...current,
        line1: [streetNumber, route].filter(Boolean).join(' ') || premise || place.formatted_address || current.line1,
        line2: placeComponent(place, 'subpremise') || current.line2,
        city: placeComponent(place, 'locality')
          || placeComponent(place, 'postal_town')
          || placeComponent(place, 'administrative_area_level_2')
          || current.city,
        state: placeComponent(place, 'administrative_area_level_1') || current.state,
        postalCode: placeComponent(place, 'postal_code') || current.postalCode,
        country: placeComponent(place, 'country') || current.country,
      };
    });
    setSelectedLocation(location);
    setFocusedAddressId(null);
    revealAddressEditor();
  }

  function openAddressForm() {
    setForm(emptyAddressForm);
    setSelectedLocation(null);
    setFocusedAddressId(null);
    revealAddressEditor();
  }

  function closeAddressForm() {
    setForm(emptyAddressForm);
    setSelectedLocation(null);
    setFocusedAddressId(addresses?.find((address) => address.is_default)?.id || addresses?.[0]?.id || null);
    setShowForm(false);
  }

  return (
    <PanelShell title="Delivery addresses" subtitle="Keep delivery details ready for a faster, smoother checkout.">
      <InlineError message={error} />
      {!addresses ? (
        <div className="grid min-h-72 place-items-center rounded-3xl bg-cream text-sm font-semibold text-slate-500">
          Loading your delivery locations…
        </div>
      ) : (
        <div className="overflow-hidden rounded-3xl border border-sage bg-white shadow-sm xl:grid xl:grid-cols-[minmax(0,1.2fr)_minmax(26rem,0.85fr)]">
          <DeliveryMapBoundary onAddAddress={openAddressForm} embedded>
            <AddressMap
              addresses={addresses}
              selectedLocation={selectedLocation}
              focusedAddressId={focusedAddressId}
              onAddAddress={openAddressForm}
              onMapAddressSelected={handlePlaceSelected}
            />
          </DeliveryMapBoundary>
          {showForm ? (
            <form ref={formRef} onSubmit={submit} className="min-w-0 bg-white p-5 sm:p-6">
              <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Delivery details</p>
                  <h3 className="mt-1 text-xl font-black text-ink">Confirm your drop-off</h3>
                  <p className="mt-1 text-sm text-slate-500">Review the address details before saving this location.</p>
                </div>
                <span className={`rounded-full px-3 py-1 text-xs font-bold ${selectedLocation ? 'bg-emerald-100 text-emerald-800' : 'bg-sage text-brand'}`}>
                  {selectedLocation ? 'Location matched' : 'Add details'}
                </span>
              </div>
              <GoogleAddressField
                value={form.line1}
                autoFocus
                onChange={(value) => {
                  setSelectedLocation(null);
                  setForm({ ...form, line1: value });
                }}
                onPlaceSelected={handlePlaceSelected}
              />
              <div className={`mb-5 rounded-2xl border p-3 text-sm ${selectedLocation ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-sage bg-cream text-slate-600'}`}>
                <p className="font-bold">{selectedLocation ? 'Location matched' : 'Address details'}</p>
                <p className="mt-1 text-xs">
                  {selectedLocation
                    ? 'This delivery location will be saved with your address.'
                    : 'Search for an address to complete the fields, or enter the details manually.'}
                </p>
              </div>
              <div className="grid gap-x-4 sm:grid-cols-2">
                <label className="block text-sm font-bold text-slate-700">
                  <span className="mb-1.5 block">Location label</span>
                  <input
                    className="field"
                    placeholder="Home, Office…"
                    required
                    value={form.label}
                    onChange={(event) => setForm({ ...form, label: event.target.value })}
                  />
                </label>
                <label className="block text-sm font-bold text-slate-700">
                  <span className="mb-1.5 block">Recipient name</span>
                  <input
                    className="field"
                    placeholder="Full name"
                    required
                    minLength={2}
                    value={form.recipientName}
                    onChange={(event) => setForm({ ...form, recipientName: event.target.value })}
                  />
                </label>
                <label className="block text-sm font-bold text-slate-700">
                  <span className="mb-1.5 block">Phone number</span>
                  <input
                    className="field"
                    placeholder="01X-XXXXXXX"
                    required
                    minLength={5}
                    value={form.phone}
                    onChange={(event) => setForm({ ...form, phone: event.target.value })}
                  />
                </label>
                <label className="block text-sm font-bold text-slate-700">
                  <span className="mb-1.5 block">Address line 2 <span className="font-normal text-slate-400">(optional)</span></span>
                  <input
                    className="field"
                    placeholder="Unit, floor, building"
                    value={form.line2}
                    onChange={(event) => setForm({ ...form, line2: event.target.value })}
                  />
                </label>
                <label className="block text-sm font-bold text-slate-700">
                  <span className="mb-1.5 block">City</span>
                  <input
                    className="field"
                    placeholder="City"
                    required
                    minLength={2}
                    value={form.city}
                    onChange={(event) => setForm({ ...form, city: event.target.value })}
                  />
                </label>
                <label className="block text-sm font-bold text-slate-700">
                  <span className="mb-1.5 block">State <span className="font-normal text-slate-400">(optional)</span></span>
                  <input
                    className="field"
                    placeholder="State"
                    value={form.state}
                    onChange={(event) => setForm({ ...form, state: event.target.value })}
                  />
                </label>
                <label className="block text-sm font-bold text-slate-700">
                  <span className="mb-1.5 block">Postal code</span>
                  <input
                    className="field"
                    placeholder="Postcode"
                    required
                    minLength={3}
                    value={form.postalCode}
                    onChange={(event) => setForm({ ...form, postalCode: event.target.value })}
                  />
                </label>
                <label className="block text-sm font-bold text-slate-700">
                  <span className="mb-1.5 block">Country</span>
                  <input
                    className="field"
                    placeholder="Country"
                    required
                    minLength={2}
                    value={form.country}
                    onChange={(event) => setForm({ ...form, country: event.target.value })}
                  />
                </label>
              </div>
              <label className="mb-4 flex items-center gap-2 text-sm text-slate-600">
                <input
                  type="checkbox"
                  checked={form.isDefault}
                  onChange={(event) => setForm({ ...form, isDefault: event.target.checked })}
                />
                Use as my default address
              </label>
              <div className="flex flex-wrap gap-3">
                <button
                  className="rounded-xl bg-brand px-5 py-2.5 font-bold text-white transition hover:bg-emerald-800 disabled:opacity-60"
                  disabled={saving}
                >
                  {saving ? 'Saving…' : 'Save delivery address'}
                </button>
                <button
                  type="button"
                  className="rounded-xl border border-sage px-5 py-2.5 font-bold transition hover:bg-sage"
                  onClick={closeAddressForm}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <section className="flex min-h-[31rem] min-w-0 flex-col bg-white p-5 sm:p-6">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Delivery details</p>
                  <h3 className="mt-1 text-lg font-black text-ink">Saved locations</h3>
                  <p className="mt-1 text-sm text-slate-500">Review and manage your saved delivery locations.</p>
                </div>
                <span className="rounded-full bg-sage px-3 py-1 text-xs font-bold text-brand">
                  {addresses.length} saved
                </span>
              </div>
              <div className="mt-4 max-h-[22rem] flex-1 space-y-3 overflow-y-auto pr-1 xl:max-h-none">
                {addresses.length === 0 ? (
                  <EmptyState>Add your first delivery address to get started.</EmptyState>
                ) : (
                  addresses.map((address) => {
                    const isFocused = address.id === focusedAddressId;
                    return (
                      <div
                        key={address.id}
                        className={`rounded-2xl border p-3 transition ${isFocused ? 'border-brand bg-emerald-50 shadow-sm' : 'border-sage bg-white hover:border-brand/60'}`}
                      >
                        <button
                          type="button"
                          className="block w-full text-left"
                          aria-pressed={isFocused}
                          onClick={() => {
                            setSelectedLocation(null);
                            setFocusedAddressId(address.id);
                          }}
                        >
                          <div className="flex items-center justify-between gap-3">
                            <p className="font-bold text-ink">{address.label}</p>
                            {address.is_default && (
                              <span className="rounded-full bg-brand px-2.5 py-1 text-[10px] font-black uppercase tracking-wider text-white">
                                Default
                              </span>
                            )}
                          </div>
                          <p className="mt-2 text-sm font-semibold text-slate-700">
                            {address.line1}{address.line2 ? `, ${address.line2}` : ''}
                          </p>
                          <p className="mt-0.5 text-xs text-slate-500">
                            {address.postal_code} {address.city}{address.state ? `, ${address.state}` : ''}
                          </p>
                        </button>
                        <div className="mt-3 flex items-center justify-between gap-3 border-t border-sage pt-3">
                          <span className="text-xs text-slate-500">{address.recipient_name}</span>
                          <div className="flex items-center gap-3">
                            {!address.is_default && (
                              <button
                                type="button"
                                className="text-xs font-bold text-brand hover:underline"
                                onClick={() => void makeDefault(address.id)}
                              >
                                Make default
                              </button>
                            )}
                            <button
                              type="button"
                              className="text-xs font-bold text-red-600 hover:underline"
                              onClick={() => void remove(address.id)}
                            >
                              Remove
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
              <button
                type="button"
                className="mt-4 w-full rounded-xl bg-brand px-4 py-3 text-sm font-bold text-white transition hover:bg-emerald-800"
                onClick={openAddressForm}
              >
                + Add delivery location
              </button>
            </section>
          )}
        </div>
      )}
    </PanelShell>
  );
}

/* ---------------------------------- Favorites ---------------------------------- */

export function FavoritesPanel() {
  const [restaurants, setRestaurants] = useState<Restaurant[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState('');

  function loadRestaurants(cursor?: string | null) {
    const params = new URLSearchParams({ limit: '24' });
    if (cursor) params.set('cursor', cursor);
    return api<{ restaurants: Restaurant[]; nextCursor: string | null }>(`/restaurants?${params}`).then((response) => {
      setRestaurants((current) => cursor ? [...(current || []), ...response.restaurants] : response.restaurants);
      setNextCursor(response.nextCursor);
    });
  }

  useEffect(() => {
    loadRestaurants().catch((requestError) => setError(errorMessage(requestError)));
  }, []);

  async function toggle(restaurant: Restaurant) {
    setError('');
    try {
      await api(`/favorites/${restaurant.id}`, { method: restaurant.isFavorite ? 'DELETE' : 'POST' });
      setRestaurants((current) =>
        (current || []).map((item) =>
          item.id === restaurant.id ? { ...item, isFavorite: !item.isFavorite } : item,
        ),
      );
    } catch (requestError) {
      setError(errorMessage(requestError));
    }
  }

  const favorites = (restaurants || []).filter((item) => item.isFavorite);

  return (
    <PanelShell title="Favorites" subtitle="Tap the heart to keep restaurants on your wishlist.">
      <InlineError message={error} />
      {!restaurants ? (
        <p className="text-slate-500">Loading…</p>
      ) : (
        <>
          <p className="mb-4 text-sm font-semibold text-slate-500">
            {favorites.length === 0
              ? 'You have no favorites yet.'
              : `${favorites.length} favorite${favorites.length > 1 ? 's' : ''} saved.`}
          </p>
          <div className="grid gap-4 md:grid-cols-2">
            {restaurants.map((restaurant) => (
              <div
                key={restaurant.id}
                className={`flex items-center justify-between rounded-2xl border p-5 ${
                  restaurant.isFavorite ? 'border-brand bg-cream' : 'border-sage'
                }`}
              >
                <div>
                  <p className="font-bold">{restaurant.name}</p>
                  <p className="text-sm text-slate-500">
                    {restaurantCuisine(restaurant)} · {restaurant.city}
                  </p>
                </div>
                <button
                  type="button"
                  aria-label={restaurant.isFavorite ? 'Remove from favorites' : 'Add to favorites'}
                  className={`text-2xl transition ${restaurant.isFavorite ? 'text-red-500' : 'text-slate-300 hover:text-red-400'}`}
                  onClick={() => toggle(restaurant)}
                >
                  {restaurant.isFavorite ? '♥' : '♡'}
                </button>
              </div>
            ))}
          </div>
          {nextCursor && <button type="button" className="mt-4 rounded-xl border border-brand px-4 py-2 text-sm font-bold text-brand" onClick={() => void loadRestaurants(nextCursor).catch((requestError) => setError(errorMessage(requestError)))}>Show more restaurants</button>}
        </>
      )}
    </PanelShell>
  );
}

/* ----------------------------- Restaurant menus ----------------------------- */

function allItemOptions(item: PublicMenuItem) {
  return [...item.variations, ...item.addOnGroups].flatMap((group) => group.options);
}

function cartLineUnitPrice(line: CartLine) {
  const selected = new Set([...line.variationOptionIds, ...line.addOnIds]);
  return line.item.currentPriceCents + allItemOptions(line.item).filter((option) => selected.has(option.id)).reduce((sum, option) => sum + option.priceCents, 0);
}

function RestaurantCustomerReviews({ restaurant, reviews }: { restaurant: Restaurant; reviews: PublicRestaurantReview[] }) {
  const calculatedAverage = reviews.length ? reviews.reduce((sum, review) => sum + review.rating, 0) / reviews.length : 0;
  const suppliedAverage = Number(restaurant.reviewSummary?.averageRating);
  const suppliedCount = Number(restaurant.reviewSummary?.reviewCount);
  const averageRating = Math.max(0, Math.min(5, Number.isFinite(suppliedAverage) ? suppliedAverage : calculatedAverage));
  const reviewCount = Number.isFinite(suppliedCount) && suppliedCount >= 0 ? suppliedCount : reviews.length;

  return (
    <section className="mb-6 overflow-hidden rounded-2xl border border-sage bg-white" aria-labelledby="restaurant-customer-reviews">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-sage bg-slate-50 px-4 py-4">
        <div>
          <h3 id="restaurant-customer-reviews" className="text-lg font-black text-ink">Customer reviews</h3>
          <p className="mt-1 text-sm text-slate-500">Feedback from customers after a delivered order.</p>
        </div>
        {reviewCount > 0 && (
          <div className="flex items-baseline gap-1.5 rounded-xl bg-amber-50 px-3 py-2 text-amber-900" aria-label={`${averageRating.toFixed(1)} out of 5 stars from ${reviewCount} customer ${reviewCount === 1 ? 'review' : 'reviews'}`}>
            <span aria-hidden="true" className="text-lg text-amber-500">★</span>
            <span className="text-lg font-black">{averageRating.toFixed(1)}</span>
            <span className="text-xs font-semibold text-amber-800">({reviewCount} {reviewCount === 1 ? 'review' : 'reviews'})</span>
          </div>
        )}
      </header>
      {reviews.length === 0 ? (
        <p className="px-4 py-5 text-sm text-slate-500">No customer reviews yet.</p>
      ) : (
        <div className="grid gap-px bg-sage sm:grid-cols-2">
          {reviews.map((review) => (
            <article key={review.id} className="bg-white p-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="font-bold text-ink">{review.reviewerName || 'Customer'}</p>
                  <p className="mt-0.5 text-xs font-semibold uppercase tracking-wide text-slate-400">Delivered order review</p>
                </div>
                <div className="shrink-0 text-right">
                  <Stars rating={Math.max(1, Math.min(5, Math.round(review.rating)))} />
                  <p className="mt-1 text-xs text-slate-400">{formatDate(review.createdAt)}</p>
                </div>
              </div>
              {review.comment && <p className="mt-3 text-sm leading-6 text-slate-600">{review.comment}</p>}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

export function RestaurantMenuPanel() {
  const [restaurants, setRestaurants] = useState<Restaurant[] | null>(null);
  const [restaurantCursor, setRestaurantCursor] = useState<string | null>(null);
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [addresses, setAddresses] = useState<Address[] | null>(null);
  const [loyaltyRewards, setLoyaltyRewards] = useState<LoyaltyReward[]>([]);
  const [selectedAddressId, setSelectedAddressId] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<OrderPaymentMethod>('CASH');
  const [stripeEnabled, setStripeEnabled] = useState(false);
  const [menu, setMenu] = useState<RestaurantMenu | null>(null);
  const [menuLoading, setMenuLoading] = useState(false);
  const [customizing, setCustomizing] = useState<PublicMenuItem | null>(null);
  const [cart, setCart] = useState<CartLine[]>([]);
  const [couponCode, setCouponCode] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [placing, setPlacing] = useState(false);
  const [reviewingRestaurantOrderId, setReviewingRestaurantOrderId] = useState<string | null>(null);

  function loadRestaurantPage(cursor?: string | null) {
    const params = new URLSearchParams({ limit: '24' });
    if (cursor) params.set('cursor', cursor);
    return api<{ restaurants: Restaurant[]; nextCursor: string | null }>(`/restaurants?${params}`).then((response) => {
      setRestaurants((current) => cursor ? [...(current || []), ...response.restaurants] : response.restaurants);
      setRestaurantCursor(response.nextCursor);
    });
  }

  useEffect(() => {
    loadRestaurantPage().catch((requestError) => setError(errorMessage(requestError)));
    api<{ orders: Order[] }>('/orders')
      .then((response) => setOrders(response.orders))
      .catch(() => undefined);
    api<{ addresses: Address[] }>('/addresses')
      .then((response) => {
        setAddresses(response.addresses);
        setSelectedAddressId(response.addresses.find((address) => address.is_default)?.id || response.addresses[0]?.id || '');
      })
      .catch((requestError) => setError(errorMessage(requestError)));
    api<{ stripeEnabled: boolean }>('/billing/config')
      .then((response) => setStripeEnabled(Boolean(response.stripeEnabled)))
      .catch(() => setStripeEnabled(false));
    api<LoyaltyData>('/loyalty')
      .then((response) => setLoyaltyRewards(response.rewards))
      .catch((requestError) => setError(errorMessage(requestError)));
  }, []);

  async function openRestaurant(restaurant: Restaurant) {
    if (cart.length && menu?.restaurant.id !== restaurant.id && !window.confirm('Your cart belongs to another restaurant. Clear it and view this menu?')) return;
    if (menu?.restaurant.id !== restaurant.id) {
      setCart([]);
      setCouponCode('');
    }
    setError(''); setNotice(''); setMenuLoading(true);
    try {
      const response = await api<RestaurantMenu>(`/restaurants/${restaurant.id}/menu`);
      setMenu(response);
    } catch (requestError) { setError(errorMessage(requestError)); } finally { setMenuLoading(false); }
  }

  function addLine(line: Omit<CartLine, 'key'>) {
    const key = `${line.item.id}:${[...line.variationOptionIds].sort().join(',')}:${[...line.addOnIds].sort().join(',')}`;
    setCart((current) => {
      const match = current.find((entry) => entry.key === key);
      return match ? current.map((entry) => entry.key === key ? { ...entry, quantity: entry.quantity + line.quantity } : entry) : [...current, { ...line, key }];
    });
    setCustomizing(null);
    setNotice(`${line.item.name} added to your cart.`);
  }

  async function checkout() {
    if (!menu || cart.length === 0) return;
    if (!selectedAddressId) {
      setError('Add a delivery address in Account → Addresses before placing this order.');
      return;
    }
    if (paymentMethod === 'STRIPE' && !stripeEnabled) {
      setError('Stripe checkout is not available right now.');
      return;
    }
    const enteredCouponCode = couponCode.trim();
    setError(''); setNotice(''); setPlacing(true);
    try {
      const response = await api<{ order: Order; checkoutUrl?: string }>('/orders', {
        method: 'POST',
        body: JSON.stringify({
          items: cart.map((line) => ({ menuItemId: line.item.id, quantity: line.quantity, variationOptionIds: line.variationOptionIds, addOnIds: line.addOnIds })),
          addressId: selectedAddressId,
          couponCode: enteredCouponCode || undefined,
          paymentMethod,
        }),
      });
      if (response.checkoutUrl) {
        window.location.assign(response.checkoutUrl);
        return;
      }
      setCart([]);
      setCouponCode('');
      if (enteredCouponCode) setLoyaltyRewards((current) => current.filter((reward) => reward.code.toUpperCase() !== enteredCouponCode.toUpperCase()));
      setNotice(`Order placed at ${menu.restaurant.name} with cash on delivery. Order ${response.order.id.slice(0, 8).toUpperCase()} is pending confirmation.${response.order.discountCents ? ` ${formatMoney(response.order.discountCents)} discount applied.` : ''}`);
    } catch (requestError) { setError(errorMessage(requestError)); } finally { setPlacing(false); }
  }

  const cartTotal = cart.reduce((sum, line) => sum + cartLineUnitPrice(line) * line.quantity, 0);
  const restaurantOrdersForReview = menu
    ? (orders || []).filter((order) => order.status === 'DELIVERED' && order.restaurantId === menu.restaurant.id && canReviewOrderTarget(order, 'RESTAURANT'))
    : [];
  return (
    <PanelShell
      title={menu ? menu.restaurant.name : 'Browse restaurants'}
      subtitle={menu ? 'Choose items from the menu. Prices are calculated from the restaurant’s live catalogue.' : 'Choose a restaurant, browse its live menu, and add dishes to your cart.'}
    >
      <InlineError message={error} />
      {notice && <p className="mb-4 rounded-xl bg-emerald-50 p-3 text-sm font-semibold text-emerald-800">{notice}</p>}
      {!menu ? (
        !restaurants ? <p className="text-slate-500">Loading restaurants…</p> : (
          <>
          <div className="grid gap-4 md:grid-cols-2">
            {restaurants.map((restaurant) => (
              <button key={restaurant.id} type="button" className="group overflow-hidden rounded-2xl border border-sage text-left transition hover:border-brand hover:shadow-sm" onClick={() => void openRestaurant(restaurant)}>
                <div className="h-24 bg-gradient-to-br from-brand to-emerald-700">{restaurant.bannerUrl && <img src={restaurant.bannerUrl} alt="" className="h-full w-full object-cover" />}</div>
                <div className="relative p-5">
                  <div className="absolute -top-8 grid h-14 w-14 place-items-center overflow-hidden rounded-2xl border-4 border-white bg-sage font-black text-brand">{restaurant.logoUrl ? <img src={restaurant.logoUrl} alt="" className="h-full w-full object-cover" /> : restaurant.name.slice(0, 1)}</div>
                  <div className="ml-16"><p className="font-black group-hover:text-brand">{restaurant.name}</p><p className="mt-1 text-sm text-slate-500">{restaurantCuisine(restaurant)} · {restaurant.city}</p></div>
                  <div className="mt-4 flex flex-wrap gap-2 text-xs font-bold"><span className={`rounded-full px-2.5 py-1 ${restaurant.status === 'OPEN' ? 'bg-emerald-100 text-emerald-800' : restaurant.status === 'BUSY' ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-600'}`}>{restaurant.status === 'OPEN' ? 'Open' : restaurant.status === 'BUSY' ? 'Busy' : 'Closed'}</span>{restaurant.minimumOrderCents !== undefined && <span className="rounded-full bg-slate-100 px-2.5 py-1 text-slate-600">Min. {formatMoney(restaurant.minimumOrderCents)}</span>}</div>
                </div>
              </button>
            ))}
          </div>
          {restaurantCursor && <button type="button" className="mt-4 rounded-xl border border-brand px-4 py-2 text-sm font-bold text-brand" onClick={() => void loadRestaurantPage(restaurantCursor).catch((requestError) => setError(errorMessage(requestError)))}>Show more restaurants</button>}
          </>
        )
      ) : (
        <div>
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
            <button type="button" className="text-sm font-bold text-brand hover:underline" onClick={() => { setMenu(null); setCart([]); setCouponCode(''); setNotice(''); setReviewingRestaurantOrderId(null); }}>← All restaurants</button>
            <span className={`rounded-full px-3 py-1 text-xs font-bold ${menu.restaurant.status === 'OPEN' ? 'bg-emerald-100 text-emerald-800' : menu.restaurant.status === 'BUSY' ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-600'}`}>{menu.restaurant.status === 'OPEN' ? 'Open for orders' : menu.restaurant.status === 'BUSY' ? 'Busy — longer wait' : 'Closed'}</span>
          </div>
          <div className="mb-6 grid gap-4 rounded-2xl border border-sage bg-cream p-4 sm:grid-cols-[minmax(0,1fr)_minmax(260px,340px)]">
            <div><p className="text-sm font-bold uppercase tracking-[.14em] text-brand">{restaurantCuisine(menu.restaurant)}</p>{menu.restaurant.description && <p className="mt-2 text-sm text-slate-600">{menu.restaurant.description}</p>}<p className="mt-2 text-sm font-semibold text-slate-500">Minimum order: {formatMoney(menu.restaurant.minimumOrderCents || 0)}</p></div>
            <div><p className="mb-2 text-sm font-black text-ink">Business hours</p><RestaurantHours hours={menu.restaurant.businessHours} /></div>
          </div>
          <RestaurantCustomerReviews restaurant={menu.restaurant} reviews={menu.reviews || []} />
          {restaurantOrdersForReview.length > 0 && (
            <section className="mb-6 rounded-2xl border border-amber-200 bg-amber-50 p-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2"><div><p className="font-black text-amber-950">Share feedback for {menu.restaurant.name}</p><p className="mt-1 text-sm text-amber-900">You have {restaurantOrdersForReview.length} delivered {restaurantOrdersForReview.length === 1 ? 'order' : 'orders'} awaiting a restaurant review.</p></div><span className="rounded-full bg-white px-2.5 py-1 text-xs font-bold text-amber-800">Delivered orders</span></div>
              <div className="mt-4 grid gap-3">
                {restaurantOrdersForReview.map((order) => (
                  <article key={order.id} className="rounded-xl border border-amber-100 bg-white p-4">
                    {reviewingRestaurantOrderId === order.id ? (
                      <ReviewForm
                        orderId={order.id}
                        target="RESTAURANT"
                        targetName={menu.restaurant.name}
                        onDone={() => {
                          setReviewingRestaurantOrderId(null);
                          setOrders((current) => (current || []).map((item) => item.id === order.id ? markOrderTargetReviewed(item, 'RESTAURANT') : item));
                        }}
                        onCancel={() => setReviewingRestaurantOrderId(null)}
                      />
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-3"><div><p className="font-bold">Order {order.id.slice(0, 8).toUpperCase()}</p><p className="mt-1 text-xs text-slate-500">Delivered {formatDate(order.updatedAt || order.createdAt)}</p></div><button type="button" className="rounded-xl bg-amber-500 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-amber-600" onClick={() => setReviewingRestaurantOrderId(order.id)}>Leave a review</button></div>
                    )}
                  </article>
                ))}
              </div>
            </section>
          )}
          {menuLoading ? <p className="py-10 text-center text-slate-500">Loading menu…</p> : (
            <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
              <div className="space-y-7">
                {menu.categories.length === 0 ? <EmptyState>This restaurant has not published menu items yet.</EmptyState> : menu.categories.map((category) => (
                  <section key={category.id}>
                    <div className="mb-3"><h3 className="text-xl font-black">{category.name}</h3>{category.description && <p className="text-sm text-slate-500">{category.description}</p>}</div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      {category.items.map((item) => (
                        <button key={item.id} type="button" className="flex gap-3 rounded-2xl border border-sage p-3 text-left transition hover:border-brand hover:shadow-sm" onClick={() => setCustomizing(item)}>
                          <div className="grid h-20 w-20 shrink-0 place-items-center overflow-hidden rounded-xl bg-sage font-black text-brand">{item.imageUrl ? <img src={item.imageUrl} alt="" className="h-full w-full object-cover" /> : item.name.slice(0, 1)}</div>
                          <div className="min-w-0 flex-1"><p className="font-bold">{item.name}</p><p className="mt-1 line-clamp-2 text-xs text-slate-500">{item.description || 'Made fresh to order.'}</p><div className="mt-2 flex items-center gap-2"><span className="font-black text-brand">{formatMoney(item.currentPriceCents)}</span>{item.currentPriceCents < item.basePriceCents && <span className="text-xs text-slate-400 line-through">{formatMoney(item.basePriceCents)}</span>}</div><p className="mt-1 text-xs font-semibold text-slate-400">{item.preparationTimeMinutes} min</p></div>
                        </button>
                      ))}
                    </div>
                  </section>
                ))}
              </div>
              <CustomerCart cart={cart} restaurant={menu.restaurant} addresses={addresses} selectedAddressId={selectedAddressId} totalCents={cartTotal} couponCode={couponCode} loyaltyRewards={loyaltyRewards} placing={placing} paymentMethod={paymentMethod} stripeEnabled={stripeEnabled} onAddressChange={setSelectedAddressId} onCouponChange={setCouponCode} onPaymentMethodChange={setPaymentMethod} onUpdate={(key, quantity) => setCart((current) => quantity === 0 ? current.filter((line) => line.key !== key) : current.map((line) => line.key === key ? { ...line, quantity } : line))} onCheckout={() => void checkout()} />
            </div>
          )}
        </div>
      )}
      {customizing && <MenuItemCustomizer item={customizing} onClose={() => setCustomizing(null)} onAdd={addLine} />}
    </PanelShell>
  );
}

function CustomerCart({
  cart,
  restaurant,
  addresses,
  selectedAddressId,
  totalCents,
  couponCode,
  loyaltyRewards,
  placing,
  paymentMethod,
  stripeEnabled,
  onAddressChange,
  onCouponChange,
  onPaymentMethodChange,
  onUpdate,
  onCheckout,
}: {
  cart: CartLine[];
  restaurant: Restaurant;
  addresses: Address[] | null;
  selectedAddressId: string;
  totalCents: number;
  couponCode: string;
  loyaltyRewards: LoyaltyReward[];
  placing: boolean;
  paymentMethod: OrderPaymentMethod;
  stripeEnabled: boolean;
  onAddressChange: (id: string) => void;
  onCouponChange: (code: string) => void;
  onPaymentMethodChange: (method: OrderPaymentMethod) => void;
  onUpdate: (key: string, quantity: number) => void;
  onCheckout: () => void;
}) {
  const canOrder = restaurant.status === 'OPEN' || restaurant.status === 'BUSY';
  const meetsMinimum = totalCents >= (restaurant.minimumOrderCents || 0);
  const canCheckout = canOrder && meetsMinimum && Boolean(selectedAddressId) && (paymentMethod === 'CASH' || stripeEnabled) && !placing;
  const selectedLoyaltyReward = loyaltyRewards.find((reward) => reward.code.toUpperCase() === couponCode.trim().toUpperCase());
  const estimatedDiscountCents = selectedLoyaltyReward ? Math.min(totalCents, selectedLoyaltyReward.valueCents) : 0;

  return (
    <aside className="h-fit rounded-2xl bg-ink p-5 text-white lg:sticky lg:top-5">
      <p className="text-xs font-bold uppercase tracking-[.16em] text-emerald-200">Your order</p>
      <h3 className="mt-1 text-xl font-black">Cart</h3>
      {cart.length === 0 ? (
        <p className="mt-5 text-sm text-slate-300">Add items from the menu to begin your order.</p>
      ) : (
        <div className="mt-5 space-y-4">
          {cart.map((line) => (
            <div key={line.key} className="border-b border-white/10 pb-4">
              <div className="flex gap-3">
                <div className="min-w-0 flex-1">
                  <p className="font-bold">{line.item.name}</p>
                  <p className="mt-1 text-xs text-slate-300">
                    {[...line.variationOptionIds, ...line.addOnIds]
                      .map((id) => allItemOptions(line.item).find((option) => option.id === id)?.name)
                      .filter(Boolean)
                      .join(', ') || 'Standard'}
                  </p>
                </div>
                <p className="font-bold">{formatMoney(cartLineUnitPrice(line) * line.quantity)}</p>
              </div>
              <div className="mt-3 flex items-center gap-3">
                <button type="button" className="grid h-7 w-7 place-items-center rounded-full bg-white/10 font-bold hover:bg-white/20" onClick={() => onUpdate(line.key, line.quantity - 1)}>−</button>
                <span className="w-4 text-center text-sm font-bold">{line.quantity}</span>
                <button type="button" className="grid h-7 w-7 place-items-center rounded-full bg-white/10 font-bold hover:bg-white/20" onClick={() => onUpdate(line.key, line.quantity + 1)}>+</button>
              </div>
            </div>
          ))}

          <div className="space-y-1 pt-1">
            {estimatedDiscountCents > 0 && <div className="flex items-center justify-between text-sm text-slate-300"><span>Subtotal</span><span>{formatMoney(totalCents)}</span></div>}
            {estimatedDiscountCents > 0 && <div className="flex items-center justify-between text-sm font-semibold text-emerald-200"><span>RM2 loyalty reward</span><span>−{formatMoney(estimatedDiscountCents)}</span></div>}
            <div className="flex items-center justify-between text-lg font-black"><span>Total</span><span>{formatMoney(totalCents - estimatedDiscountCents)}</span></div>
          </div>
          <p className="text-xs text-slate-300">Calculated from the live menu. The server confirms all prices and discounts at checkout.</p>

          <label className="block text-sm font-bold text-white">
            Coupon code
            <input className="field mt-2 !mb-0 bg-white text-ink" value={couponCode} maxLength={40} autoCapitalize="characters" placeholder="Enter a coupon code" onChange={(event) => onCouponChange(event.target.value)} />
          </label>
          {loyaltyRewards.length > 0 && (
            <div className="rounded-xl bg-emerald-300/15 p-3">
              <p className="text-sm font-black text-emerald-100">Your RM2 loyalty coupons</p>
              <p className="mt-1 text-xs text-slate-300">Every 60 points unlocks one coupon, valid at any restaurant.</p>
              <div className="mt-3 space-y-2">
                {loyaltyRewards.map((reward) => (
                  <button key={reward.code} type="button" className={`w-full rounded-lg border px-3 py-2 text-left transition ${selectedLoyaltyReward?.code === reward.code ? 'border-emerald-200 bg-emerald-200/20' : 'border-white/15 hover:border-emerald-200/70'}`} onClick={() => onCouponChange(reward.code)}>
                    <span className="block text-sm font-bold text-white">Use {formatMoney(reward.valueCents)} off</span>
                    <span className="mt-0.5 block break-all text-[11px] font-semibold tracking-wide text-emerald-100">{reward.code}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {selectedLoyaltyReward && <p className="rounded-lg bg-emerald-300/15 p-3 text-xs font-semibold text-emerald-100">Your RM2 loyalty coupon is selected and will be used once this order is placed.</p>}
          {!meetsMinimum && <p className="rounded-lg bg-amber-300/15 p-3 text-xs font-semibold text-amber-100">Add {formatMoney((restaurant.minimumOrderCents || 0) - totalCents)} to reach the minimum order.</p>}
          {addresses && addresses.length > 0 ? (
            <label className="block text-sm font-bold text-white">
              Delivery address
              <select className="field mt-2 !mb-0 bg-white text-ink" value={selectedAddressId} onChange={(event) => onAddressChange(event.target.value)}>
                <option value="">Choose a saved address</option>
                {addresses.map((address) => <option key={address.id} value={address.id}>{address.label} · {address.line1}, {address.city}</option>)}
              </select>
            </label>
          ) : addresses && addresses.length === 0 ? (
            <p className="rounded-lg bg-amber-300/15 p-3 text-xs font-semibold text-amber-100">Add a delivery address in Account → Addresses before placing this order.</p>
          ) : (
            <p className="text-xs text-slate-300">Loading your saved delivery addresses…</p>
          )}
          <label className="block text-sm font-bold text-white" htmlFor="checkout-payment-method">
            Payment method
            <select id="checkout-payment-method" className="field mt-2 !mb-0 bg-white text-ink" value={paymentMethod} onChange={(event) => onPaymentMethodChange(event.target.value as OrderPaymentMethod)}>
              <option value="CASH">Cash on delivery</option>
              <option value="STRIPE" disabled={!stripeEnabled}>Pay with Stripe</option>
            </select>
          </label>
          {paymentMethod === 'CASH' ? (
            <p className="rounded-lg bg-white/10 p-3 text-xs text-slate-200">Pay the rider in cash when your order arrives.</p>
          ) : stripeEnabled ? (
            <p className="rounded-lg bg-white/10 p-3 text-xs text-slate-200">You’ll continue to Stripe’s secure checkout page to pay by card. Card details never touch Mahbub.</p>
          ) : (
            <p className="rounded-lg bg-amber-300/15 p-3 text-xs font-semibold text-amber-100">Stripe checkout is not configured on the server yet.</p>
          )}
          <button type="button" className="w-full rounded-xl bg-emerald-400 px-4 py-3 font-bold text-ink transition hover:bg-emerald-300 disabled:cursor-not-allowed disabled:opacity-50" disabled={!canCheckout} onClick={onCheckout}>{placing ? (paymentMethod === 'STRIPE' ? 'Redirecting to Stripe…' : 'Placing order…') : !canOrder ? 'Restaurant is closed' : !selectedAddressId ? 'Choose a delivery address' : paymentMethod === 'STRIPE' ? 'Pay securely with Stripe' : 'Place order'}</button>
        </div>
      )}
    </aside>
  );
}

function MenuItemCustomizer({ item, onClose, onAdd }: { item: PublicMenuItem; onClose: () => void; onAdd: (line: Omit<CartLine, 'key'>) => void }) {
  const [variationOptionIds, setVariationOptionIds] = useState<string[]>([]);
  const [addOnIds, setAddOnIds] = useState<string[]>([]);
  const [quantity, setQuantity] = useState(1);
  const [error, setError] = useState('');
  const toggle = (id: string, selected: string[], setSelected: (ids: string[]) => void) => setSelected(selected.includes(id) ? selected.filter((value) => value !== id) : [...selected, id]);
  const selectedPrice = [...variationOptionIds, ...addOnIds].map((id) => allItemOptions(item).find((option) => option.id === id)?.priceCents || 0).reduce((sum, value) => sum + value, item.currentPriceCents);
  function add() {
    const invalid = [...item.variations.map((group) => ({ group, ids: variationOptionIds })), ...item.addOnGroups.map((group) => ({ group, ids: addOnIds }))].find(({ group, ids }) => { const count = group.options.filter((option) => ids.includes(option.id)).length; return count < group.minSelections || count > group.maxSelections; });
    if (invalid) { setError(`Please select between ${invalid.group.minSelections} and ${invalid.group.maxSelections} option(s) for ${invalid.group.name}.`); return; }
    onAdd({ item, variationOptionIds, addOnIds, quantity });
  }
  return <div className="fixed inset-0 z-50 flex items-end bg-ink/40 sm:items-center sm:justify-center sm:p-5"><div className="max-h-[94vh] w-full max-w-xl overflow-y-auto rounded-t-3xl bg-white p-5 shadow-2xl sm:rounded-3xl sm:p-7"><div className="flex items-start justify-between gap-4"><div><p className="text-xs font-bold uppercase tracking-[.16em] text-brand">Customize your item</p><h2 className="mt-1 text-2xl font-black">{item.name}</h2><p className="mt-1 text-sm text-slate-500">Starting at {formatMoney(item.currentPriceCents)}</p></div><button type="button" className="text-2xl text-slate-500" onClick={onClose}>×</button></div><div className="mt-6 space-y-6">{item.variations.map((group) => <CustomerChoiceGroup key={group.id} group={group} selected={variationOptionIds} onToggle={(id) => toggle(id, variationOptionIds, setVariationOptionIds)} />)}{item.addOnGroups.map((group) => <CustomerChoiceGroup key={group.id} group={group} selected={addOnIds} onToggle={(id) => toggle(id, addOnIds, setAddOnIds)} />)}</div>{error && <p className="mt-5 rounded-xl bg-red-50 p-3 text-sm text-red-700">{error}</p>}<div className="mt-7 flex items-center justify-between border-t border-slate-100 pt-5"><div className="flex items-center gap-3"><button type="button" className="grid h-9 w-9 place-items-center rounded-full bg-slate-100 font-bold" onClick={() => setQuantity(Math.max(1, quantity - 1))}>−</button><span className="font-bold">{quantity}</span><button type="button" className="grid h-9 w-9 place-items-center rounded-full bg-slate-100 font-bold" onClick={() => setQuantity(quantity + 1)}>+</button></div><button type="button" className="rounded-xl bg-brand px-5 py-3 font-bold text-white hover:bg-emerald-800" onClick={add}>Add · {formatMoney(selectedPrice * quantity)}</button></div></div></div>;
}

function CustomerChoiceGroup({ group, selected, onToggle }: { group: PublicChoiceGroup; selected: string[]; onToggle: (id: string) => void }) {
  return <section><div className="flex justify-between gap-3"><h3 className="font-black">{group.name}</h3><span className="text-xs font-bold text-slate-400">{group.minSelections > 0 ? `Required · choose ${group.minSelections}${group.maxSelections !== group.minSelections ? `–${group.maxSelections}` : ''}` : `Choose up to ${group.maxSelections}`}</span></div><div className="mt-2 space-y-2">{group.options.map((option) => <label key={option.id} className="flex cursor-pointer items-center gap-3 rounded-xl border border-slate-200 p-3 hover:border-brand"><input type="checkbox" checked={selected.includes(option.id)} onChange={() => onToggle(option.id)} /><span className="flex-1 text-sm font-semibold">{option.name}</span><span className="text-sm font-bold text-brand">{option.priceCents ? `+${formatMoney(option.priceCents)}` : 'Included'}</span></label>)}</div></section>;
}

/* ----------------------------------- Orders ------------------------------------ */

const statusStyles: Record<string, string> = {
  PENDING: 'bg-amber-100 text-amber-800',
  CONFIRMED: 'bg-sky-100 text-sky-800',
  PREPARING: 'bg-sky-100 text-sky-800',
  READY: 'bg-indigo-100 text-indigo-800',
  PICKED_UP: 'bg-indigo-100 text-indigo-800',
  DELIVERED: 'bg-emerald-100 text-emerald-800',
  CANCELLED: 'bg-red-100 text-red-800',
};

function canReviewOrderTarget(order: Order, target: ReviewTarget) {
  if (target === 'RESTAURANT') {
    return order.canReviewRestaurant ?? !(order.restaurantReviewed ?? order.reviewed);
  }
  return order.canReviewRider ?? Boolean((order.riderUserId || order.riderName) && !order.riderReviewed);
}

function reviewTargetsForOrder(order: Order) {
  return (['RESTAURANT', 'RIDER'] as const).filter((target) => canReviewOrderTarget(order, target));
}

function reviewTargetName(order: Order, target: ReviewTarget) {
  return target === 'RIDER' ? order.riderName || 'your rider' : order.restaurantName || 'this restaurant';
}

function markOrderTargetReviewed(order: Order, target: ReviewTarget): Order {
  return {
    ...order,
    reviewed: target === 'RESTAURANT' ? true : order.reviewed,
    restaurantReviewed: target === 'RESTAURANT' ? true : order.restaurantReviewed,
    riderReviewed: target === 'RIDER' ? true : order.riderReviewed,
    canReviewRestaurant: target === 'RESTAURANT' ? false : order.canReviewRestaurant,
    canReviewRider: target === 'RIDER' ? false : order.canReviewRider,
  };
}

export function OrdersPanel() {
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [error, setError] = useState('');
  const [reviewing, setReviewing] = useState<{ orderId: string; target: ReviewTarget } | null>(null);

  useEffect(() => {
    api<{ orders: Order[] }>('/orders')
      .then((response) => setOrders(response.orders))
      .catch((requestError) => setError(errorMessage(requestError)));
  }, []);

  return (
    <PanelShell title="Order history" subtitle="Every order you place appears here, newest first.">
      <InlineError message={error} />
      {!orders ? (
        <p className="text-slate-500">Loading…</p>
      ) : orders.length === 0 ? (
        <EmptyState>No orders yet. Browse restaurants to order from a live menu.</EmptyState>
      ) : (
        <div className="grid gap-4">
          {orders.map((order) => {
            const reviewTargets = order.status === 'DELIVERED' ? reviewTargetsForOrder(order) : [];
            const activeTarget = reviewing?.orderId === order.id ? reviewing.target : null;
            const hasReview = Boolean(order.restaurantReviewed ?? order.reviewed) || Boolean(order.riderReviewed);
            return (
              <div key={order.id} className="rounded-2xl border border-sage p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="font-bold">{order.restaurantName || 'Restaurant'}</p>
                    <p className="text-sm text-slate-500">{formatDate(order.createdAt)}</p>
                  </div>
                  <div className="flex items-center gap-3">
                    <span
                      className={`rounded-full px-3 py-1 text-xs font-bold uppercase tracking-wider ${
                        statusStyles[order.status] || 'bg-slate-100 text-slate-700'
                      }`}
                    >
                      {order.status.replace('_', ' ')}
                    </span>
                    <span className="font-black">{formatMoney(order.totalCents)}</span>
                  </div>
                </div>
                <p className="mt-3 text-sm font-semibold text-slate-600">
                  Payment: {order.paymentMethod === 'STRIPE' ? 'Stripe' : 'Cash on delivery'}
                  {[paymentStatusNote(order.paymentStatus), disputeStatusNote(order.disputeStatus)].filter(Boolean).map((note) => ` · ${note}`)}
                </p>
                {order.status === 'DELIVERED' && (
                  <div className="mt-4">
                    {activeTarget ? (
                      <ReviewForm
                        orderId={order.id}
                        target={activeTarget}
                        targetName={reviewTargetName(order, activeTarget)}
                        onDone={() => {
                          setReviewing(null);
                          setOrders((current) => (current || []).map((item) => item.id === order.id ? markOrderTargetReviewed(item, activeTarget) : item));
                        }}
                        onCancel={() => setReviewing(null)}
                      />
                    ) : reviewTargets.length > 0 ? (
                      <div className="rounded-xl bg-emerald-50 p-4">
                        <p className="font-bold text-emerald-950">How was your order?</p>
                        <p className="mt-1 text-sm text-emerald-800">Leave separate feedback for the restaurant and your rider.</p>
                        <div className="mt-3 flex flex-wrap gap-2">
                          {reviewTargets.map((target) => (
                            <button
                              key={target}
                              type="button"
                              className="rounded-lg bg-white px-3 py-2 text-sm font-bold text-brand shadow-sm ring-1 ring-emerald-200 transition hover:bg-emerald-100"
                              onClick={() => setReviewing({ orderId: order.id, target })}
                            >
                              Rate {reviewTargetLabel(target)}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : hasReview ? (
                      <p className="text-sm font-semibold text-emerald-700">Thanks for your feedback ✓</p>
                    ) : null}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </PanelShell>
  );
}

/* ----------------------------------- Payments ---------------------------------- */

export function PaymentsPanel() {
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api<{ orders: Order[] }>('/orders')
      .then((response) => setOrders(response.orders))
      .catch((requestError) => setError(errorMessage(requestError)));
  }, []);

  const paidOrders = (orders || []).filter((order) => order.paymentMethod === 'STRIPE' && order.paymentStatus === 'PAID');
  const paidTotalCents = paidOrders.reduce((sum, order) => sum + order.totalCents, 0);

  return (
    <PanelShell title="Payments" subtitle="Cards are entered securely on Stripe Checkout, never on Mahbub.">
      <InlineError message={error} />
      <section className="rounded-2xl bg-ink p-5 text-white sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-xs font-bold uppercase tracking-[.16em] text-emerald-200">Stripe Checkout</p>
            <h3 className="mt-1 text-xl font-black">Pay on Stripe’s secure page</h3>
          </div>
          <span className="rounded-full bg-white/10 px-3 py-1 text-xs font-bold text-emerald-100">Hosted payment</span>
        </div>
        <p className="mt-4 max-w-2xl text-sm leading-6 text-slate-200">Choose “Pay with Stripe” while placing an order and we’ll take you to Stripe to enter your card details. <span className="font-black tracking-tight text-white">Mahbub</span>{' '}<span className="font-semibold text-slate-100">Food Delivery</span> does not ask for, receive, or store card numbers, CVV codes, expiry dates, or payment tokens.</p>
      </section>

      <div className="mt-7 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 className="text-xl font-black">Paid Stripe orders</h3>
          <p className="mt-1 text-sm text-slate-500">Completed online payments for your account.</p>
        </div>
        {orders && paidOrders.length > 0 && <p className="text-sm font-bold text-brand">{paidOrders.length} paid · {formatMoney(paidTotalCents)}</p>}
      </div>

      {!orders ? (
        <p className="mt-5 text-slate-500">Loading payments…</p>
      ) : paidOrders.length === 0 ? (
        <EmptyState>No paid Stripe orders yet. Select “Pay with Stripe” when you check out to pay securely on Stripe.</EmptyState>
      ) : (
        <div className="mt-5 grid gap-3">
          {paidOrders.map((order) => (
            <article key={order.id} className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-sage p-5">
              <div>
                <p className="font-black">{order.restaurantName || 'Restaurant'}</p>
                <p className="mt-1 text-sm text-slate-500">Order {order.id.slice(0, 8).toUpperCase()} · Paid {formatDate(order.paidAt || order.createdAt)}</p>
              </div>
              <div className="flex items-center gap-3">
                <span className="rounded-full bg-emerald-100 px-3 py-1 text-xs font-bold uppercase tracking-wider text-emerald-800">Paid</span>
                <span className="font-black text-brand">{formatMoney(order.totalCents)}</span>
              </div>
            </article>
          ))}
        </div>
      )}
    </PanelShell>
  );
}

/* ----------------------------------- Reviews ----------------------------------- */

export function ReviewsPanel() {
  const [reviews, setReviews] = useState<Review[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api<{ reviews: Review[] }>('/reviews')
      .then((response) => setReviews(response.reviews))
      .catch((requestError) => setError(errorMessage(requestError)));
  }, []);

  return (
    <PanelShell title="Reviews & ratings" subtitle="Restaurant and rider feedback you have left on delivered orders.">
      <InlineError message={error} />
      {!reviews ? (
        <p className="text-slate-500">Loading…</p>
      ) : reviews.length === 0 ? (
        <EmptyState>No reviews yet. Open a delivered order in Order history to leave one.</EmptyState>
      ) : (
        <div className="grid gap-4">
          {reviews.map((review) => (
            <div key={review.id} className="rounded-2xl border border-sage p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-bold">{review.targetName || review.restaurantName || (review.target === 'RIDER' ? 'Rider' : 'Restaurant')}</p>
                  <p className="mt-1 text-xs font-bold uppercase tracking-wider text-slate-400">{review.target === 'RIDER' ? 'Rider review' : 'Restaurant review'}</p>
                </div>
                <Stars rating={review.rating} />
              </div>
              {review.comment && <p className="mt-2 text-slate-600">{review.comment}</p>}
              <p className="mt-2 text-sm text-slate-400">{formatDate(review.createdAt)}</p>
            </div>
          ))}
        </div>
      )}
    </PanelShell>
  );
}

/* ----------------------------------- Loyalty ----------------------------------- */

export function LoyaltyPanel() {
  const [data, setData] = useState<LoyaltyData | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api<LoyaltyData>('/loyalty')
      .then(setData)
      .catch((requestError) => setError(errorMessage(requestError)));
  }, []);

  return (
    <PanelShell title="Loyalty points" subtitle="Earn 1 point for every RM 1 spent. Every 60 points unlocks a one-use RM2 coupon for any restaurant.">
      <InlineError message={error} />
      {!data ? (
        <p className="text-slate-500">Loading…</p>
      ) : (
        <>
          <div className="mb-6 rounded-2xl bg-brand p-6 text-white">
            <p className="text-sm uppercase tracking-widest text-emerald-100">Available balance</p>
            <p className="mt-2 text-5xl font-black">{data.points}</p>
            <p className="mt-1 text-sm text-emerald-100">points</p>
          </div>
          <section className="mb-6 rounded-2xl border border-emerald-100 bg-emerald-50 p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-sm font-black text-emerald-950">Your RM2 loyalty coupons</p>
                <p className="mt-1 text-sm text-emerald-800">Use one coupon at checkout with any restaurant. Your points stay in your balance.</p>
              </div>
              <span className="rounded-full bg-white px-3 py-1 text-sm font-black text-emerald-800">{data.rewards.length} available</span>
            </div>
            {data.rewards.length === 0 ? (
              <p className="mt-4 rounded-xl bg-white/80 p-3 text-sm text-emerald-900">Keep earning — your first RM2 coupon appears as soon as you reach 60 points.</p>
            ) : (
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                {data.rewards.map((reward) => (
                  <div key={reward.code} className="rounded-xl bg-white p-4 shadow-sm">
                    <p className="font-black text-emerald-900">{formatMoney(reward.valueCents)} off any restaurant</p>
                    <p className="mt-1 text-xs font-semibold text-slate-500">Unlocked at {reward.thresholdPoints} points</p>
                    <code className="mt-3 block break-all rounded-lg bg-cream px-3 py-2 text-xs font-bold text-ink">{reward.code}</code>
                  </div>
                ))}
              </div>
            )}
          </section>
          {data.ledger.length === 0 ? (
            <EmptyState>No loyalty activity yet. Points appear here when you order.</EmptyState>
          ) : (
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-sage text-xs uppercase tracking-wider text-slate-400">
                  <th className="py-2">Date</th>
                  <th className="py-2">Reason</th>
                  <th className="py-2 text-right">Points</th>
                </tr>
              </thead>
              <tbody>
                {data.ledger.map((entry, index) => (
                  <tr key={index} className="border-b border-slate-100">
                    <td className="py-3 text-slate-500">{formatDate(entry.createdAt)}</td>
                    <td className="py-3">{entry.reason}</td>
                    <td
                      className={`py-3 text-right font-bold ${entry.points >= 0 ? 'text-emerald-700' : 'text-red-600'}`}
                    >
                      {entry.points >= 0 ? `+${entry.points}` : entry.points}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </PanelShell>
  );
}
