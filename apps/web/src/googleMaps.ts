import { api } from './api';

export type MapsLatLngLiteral = { lat: number; lng: number };

export type GooglePlace = {
  formatted_address?: string;
  geometry?: { location?: MapsLatLngLiteral };
  address_components?: Array<{
    long_name: string;
    short_name: string;
    types: string[];
  }>;
};

export type GoogleMapsApi = {
  maps: {
    Map: new (element: HTMLElement, options: GoogleMapOptions) => GoogleMap;
    Marker: new (options: GoogleMarkerOptions) => GoogleMarker;
  };
};

type GoogleMapOptions = {
  center: MapsLatLngLiteral;
  zoom: number;
  mapId: string;
  mapTypeId: 'hybrid';
  mapTypeControl: boolean;
  streetViewControl: boolean;
  fullscreenControl: boolean;
};

export type GoogleMap = {
  setCenter: (center: MapsLatLngLiteral) => void;
  setZoom: (zoom: number) => void;
  addListener: (eventName: 'click', handler: (event: GoogleMapClickEvent) => void) => GoogleMapsListener;
};

type GoogleMapClickEvent = { latLng?: { lat: () => number; lng: () => number } };

type GoogleMarkerOptions = {
  map: GoogleMap;
  position: MapsLatLngLiteral;
  title: string;
};

export type GoogleMarker = {
  setMap: (map: GoogleMap | null) => void;
};

export type MapPin = GoogleMarker;

type GoogleMapsListener = { remove: () => void };

type WindowWithGoogle = Window & {
  google?: GoogleMapsApi;
  __mahbubGoogleMapsReady?: () => void;
  gm_authFailure?: () => void;
};

let mapsPromise: Promise<GoogleMapsApi> | null = null;

export const GOOGLE_MAPS_MAP_ID = '344249d71a3e2b5d34632aae';
export const GOOGLE_MAPS_AUTH_FAILURE_EVENT = 'mahbub-google-maps-auth-failure';

export function googleMapsApiKey() {
  return import.meta.env.VITE_GOOGLE_MAPS_API_KEY?.trim() || '';
}

export function googleMapsMapId() {
  return import.meta.env.VITE_GOOGLE_MAPS_MAP_ID?.trim() || GOOGLE_MAPS_MAP_ID;
}

export function locationFromPlace(place?: GooglePlace): MapsLatLngLiteral | null {
  const location = place?.geometry?.location;
  if (!location || typeof location.lat !== 'number' || typeof location.lng !== 'number') return null;
  return location;
}

export function loadGoogleMaps() {
  if (mapsPromise) return mapsPromise;

  const apiKey = googleMapsApiKey();
  if (!apiKey) {
    return Promise.reject(
      new Error('Google Maps is not configured. Add VITE_GOOGLE_MAPS_API_KEY to the web environment.'),
    );
  }

  const existingGoogle = (window as WindowWithGoogle).google;
  if (isGoogleMapsReady(existingGoogle)) return Promise.resolve(existingGoogle);

  mapsPromise = new Promise<GoogleMapsApi>((resolve, reject) => {
    const googleWindow = window as WindowWithGoogle;
    const mapId = googleMapsMapId();
    const script = document.createElement('script');
    const previousAuthFailure = googleWindow.gm_authFailure;
    script.id = 'google-maps-platform-script';
    script.async = true;
    script.defer = true;
    googleWindow.gm_authFailure = () => {
      previousAuthFailure?.();
      window.dispatchEvent(new Event(GOOGLE_MAPS_AUTH_FAILURE_EVENT));
      reject(
        new Error(
          'Google Maps rejected this browser key. Enable Maps JavaScript API, billing, and this website URL in Google Cloud.',
        ),
      );
    };
    googleWindow.__mahbubGoogleMapsReady = () => {
      const google = googleWindow.google;
      delete googleWindow.__mahbubGoogleMapsReady;
      if (isGoogleMapsReady(google)) resolve(google);
      else reject(new Error('Google Maps loaded without the Maps JavaScript API.'));
    };
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}&v=weekly&loading=async&callback=__mahbubGoogleMapsReady&region=MY&map_ids=${encodeURIComponent(mapId)}`;
    script.onerror = () => {
      delete googleWindow.__mahbubGoogleMapsReady;
      reject(new Error('Google Maps could not load. Check the API key and allowed website referrers.'));
    };
    document.head.appendChild(script);
  }).catch((error: unknown) => {
    mapsPromise = null;
    throw error;
  });

  return mapsPromise;
}

function isGoogleMapsReady(google: GoogleMapsApi | undefined): google is GoogleMapsApi {
  return Boolean(google && typeof google.maps.Map === 'function' && typeof google.maps.Marker === 'function');
}

export async function geocodeMalaysiaQuery(query: string) {
  const trimmed = query.trim();
  if (trimmed.length < 2) throw new Error('Enter a place name first.');
  const { place } = await api<{ place: GooglePlace }>(`/geocode?query=${encodeURIComponent(trimmed)}`);
  if (!locationFromPlace(place))
    throw new Error('We could not find that place in Malaysia. Try a landmark, postcode, or fuller address.');
  return place;
}

export async function reverseGeocodeLocation(location: MapsLatLngLiteral) {
  const { place } = await api<{ place: GooglePlace | null }>(
    `/geocode/reverse?lat=${location.lat}&lng=${location.lng}`,
  );
  return place || undefined;
}

export function addMapPin(
  googleMaps: GoogleMapsApi,
  map: GoogleMap,
  position: MapsLatLngLiteral,
  title: string,
): MapPin {
  return new googleMaps.maps.Marker({ map, position, title });
}

export function clearMapPin(pin: MapPin) {
  pin.setMap(null);
}
