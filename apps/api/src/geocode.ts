import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config();
dotenv.config({ path: path.resolve(process.cwd(), '../../.env'), override: false });

export type GeocodedPlace = {
  formatted_address: string;
  address_components: Array<{ long_name: string; short_name: string; types: string[] }>;
  geometry: { location: { lat: number; lng: number } };
};

type GoogleGeocodeResponse = {
  status: string;
  error_message?: string;
  results?: Array<{
    formatted_address?: string;
    address_components?: Array<{ long_name: string; short_name: string; types: string[] }>;
    geometry?: { location?: { lat: number; lng: number } };
  }>;
};

export class GeocodeLookupError extends Error {
  constructor(
    message: string,
    readonly status: 'not-found' | 'denied' | 'misconfigured' | 'unavailable',
  ) {
    super(message);
  }
}

function geocodingApiKey() {
  return process.env.GOOGLE_GEOCODING_API_KEY?.trim() || '';
}

function deniedGeocodingError(errorMessage?: string) {
  const detail = errorMessage?.trim();
  const referrerDenied = /referer|referrer|http refer/i.test(detail || '');
  return new GeocodeLookupError(
    referrerDenied
      ? 'This Geocoding key is limited to websites. In Google Cloud set Application restrictions to None (or IP addresses), not HTTP referrers.'
      : `Google rejected the server geocoding key.${detail ? ` ${detail}` : ' Enable Geocoding API and allow this key for server use (not website referrers).'}`,
    'denied',
  );
}

function toPlace(result: NonNullable<GoogleGeocodeResponse['results']>[number]): GeocodedPlace | undefined {
  const lat = result.geometry?.location?.lat;
  const lng = result.geometry?.location?.lng;
  if (typeof lat !== 'number' || typeof lng !== 'number' || !result.formatted_address) return undefined;
  return {
    formatted_address: result.formatted_address,
    address_components: result.address_components || [],
    geometry: { location: { lat, lng } },
  };
}

async function requestGeocode(params: URLSearchParams) {
  const apiKey = geocodingApiKey();
  if (!apiKey) {
    throw new GeocodeLookupError(
      'Geocoding is not configured. Add GOOGLE_GEOCODING_API_KEY to the API environment.',
      'misconfigured',
    );
  }
  params.set('key', apiKey);
  const response = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?${params.toString()}`, {
    signal: AbortSignal.timeout(8_000),
  }).catch(() => {
    throw new GeocodeLookupError(
      'Google Geocoding API is temporarily unavailable. Try again in a moment.',
      'unavailable',
    );
  });
  if (!response.ok) {
    throw new GeocodeLookupError(
      'Google Geocoding API is temporarily unavailable. Try again in a moment.',
      'unavailable',
    );
  }
  const body = (await response.json()) as GoogleGeocodeResponse;
  if (body.status && body.status !== 'OK') {
    console.warn(`Geocoding API ${body.status}${body.error_message ? `: ${body.error_message}` : ''}`);
  }
  return body;
}

function isMalaysiaCountry(country: string) {
  const normalized = country.trim().toLowerCase();
  return normalized === 'my' || normalized === 'malaysia';
}

export async function geocodeAddress(query: string, options?: { country?: string }) {
  const trimmed = query.trim();
  if (trimmed.length < 2) {
    throw new GeocodeLookupError('Enter a place name first.', 'not-found');
  }

  const country = options?.country?.trim();
  const malaysia = !country || isMalaysiaCountry(country);
  // Malaysia lookups try a country hint first. Another country is looked up as written,
  // so a saved address outside Malaysia stays outside the delivery radius.
  const attempts = malaysia
    ? [...new Set([/malaysia/i.test(trimmed) ? trimmed : `${trimmed}, Malaysia`, trimmed])]
    : [trimmed];

  let lastStatus = 'ZERO_RESULTS';
  for (const address of attempts) {
    const params = new URLSearchParams({ address, language: 'en' });
    if (malaysia) params.set('region', 'my');
    if (country && isMalaysiaCountry(country)) params.set('components', 'country:MY');
    const body = await requestGeocode(params);
    lastStatus = body.status;
    if (body.status === 'OK') {
      const place = body.results?.map(toPlace).find(Boolean);
      if (place) return place;
    }
    if (body.status !== 'OK' && body.status !== 'ZERO_RESULTS') {
      if (body.status === 'REQUEST_DENIED') {
        throw deniedGeocodingError(body.error_message);
      }
      throw new GeocodeLookupError('Google could not look up that place. Check the Geocoding API key.', 'unavailable');
    }
  }

  throw new GeocodeLookupError(
    lastStatus === 'ZERO_RESULTS'
      ? malaysia
        ? 'We could not find that place in Malaysia. Try a landmark, postcode, or fuller address.'
        : 'We could not find that address. Try a landmark, postcode, or fuller address.'
      : 'Google could not look up that place. Check the Geocoding API key.',
    'not-found',
  );
}

export async function reverseGeocode(lat: number, lng: number) {
  const params = new URLSearchParams({
    latlng: `${lat},${lng}`,
    region: 'my',
    language: 'en',
  });
  const body = await requestGeocode(params);
  if (body.status === 'OK') {
    return body.results?.map(toPlace).find(Boolean) || null;
  }
  if (body.status === 'ZERO_RESULTS') return null;
  if (body.status === 'REQUEST_DENIED') {
    throw deniedGeocodingError(body.error_message);
  }
  throw new GeocodeLookupError('Google could not look up that place. Check the Geocoding API key.', 'unavailable');
}
