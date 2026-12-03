export type Coordinates = { latitude: number; longitude: number };

function finiteCoordinate(value: unknown) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!/^[-+]?\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function validCoordinates(latitude: unknown, longitude: unknown): Coordinates | undefined {
  const parsedLatitude = finiteCoordinate(latitude);
  const parsedLongitude = finiteCoordinate(longitude);
  if (parsedLatitude === undefined || parsedLongitude === undefined) return undefined;
  if (parsedLatitude < -90 || parsedLatitude > 90 || parsedLongitude < -180 || parsedLongitude > 180) return undefined;
  return { latitude: parsedLatitude, longitude: parsedLongitude };
}

/** Great-circle distance in kilometers, using the mean radius of the Earth. */
export function distanceKm(from: Coordinates, to: Coordinates) {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const latitudeDelta = radians(to.latitude - from.latitude);
  const longitudeDelta = radians(to.longitude - from.longitude);
  const fromLatitude = radians(from.latitude);
  const toLatitude = radians(to.latitude);
  const haversine =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(fromLatitude) * Math.cos(toLatitude) * Math.sin(longitudeDelta / 2) ** 2;
  const clampedHaversine = Math.min(1, Math.max(0, haversine));
  return 6_371.0088 * 2 * Math.atan2(Math.sqrt(clampedHaversine), Math.sqrt(1 - clampedHaversine));
}

/**
 * True when the point is inside the radius, compared in whole meters.
 * A fraction of a meter past the saved radius still counts as inside.
 */
export function isWithinDeliveryRadius(distanceKm: number, radiusKm: number) {
  if (!Number.isFinite(distanceKm) || distanceKm < 0 || !Number.isFinite(radiusKm) || radiusKm <= 0) return false;
  return Math.round(distanceKm * 1000) <= Math.round(radiusKm * 1000);
}
