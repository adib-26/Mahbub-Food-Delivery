import { describe, expect, it } from 'vitest';
import { distanceKm, isWithinDeliveryRadius, validCoordinates } from './delivery';

const earthRadiusKm = 6_371.0088;
const kmPerLatitudeDegree = (earthRadiusKm * Math.PI) / 180;

describe('validCoordinates', () => {
  it('accepts numeric strings from the database and rejects partial or impossible values', () => {
    expect(validCoordinates('3.1390', '101.6869')).toEqual({ latitude: 3.139, longitude: 101.6869 });
    expect(validCoordinates(3.139, 101.6869)).toEqual({ latitude: 3.139, longitude: 101.6869 });
    expect(validCoordinates('3.1390', null)).toBeUndefined();
    expect(validCoordinates('3.1390', '')).toBeUndefined();
    expect(validCoordinates('90.1', '0')).toBeUndefined();
    expect(validCoordinates('0', '180.1')).toBeUndefined();
    expect(validCoordinates('not-a-number', '101')).toBeUndefined();
  });
});

describe('distanceKm', () => {
  it('is zero for the same point and about one degree of latitude for a northward move', () => {
    const origin = { latitude: 3.139, longitude: 101.6869 };
    expect(distanceKm(origin, origin)).toBe(0);
    const north = { latitude: origin.latitude + 1, longitude: origin.longitude };
    expect(distanceKm(origin, north)).toBeCloseTo(kmPerLatitudeDegree, 6);
  });

  it('measures the short way across the antimeridian', () => {
    const distance = distanceKm({ latitude: 0, longitude: 179.5 }, { latitude: 0, longitude: -179.5 });
    expect(distance).toBeGreaterThan(100);
    expect(distance).toBeLessThan(120);
  });

  it('stays finite for opposite points', () => {
    const distance = distanceKm({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 180 });
    expect(Number.isFinite(distance)).toBe(true);
    expect(distance).toBeCloseTo(Math.PI * earthRadiusKm, 4);
  });
});

describe('isWithinDeliveryRadius', () => {
  it('keeps a point that is only a fraction of a meter past the saved radius', () => {
    expect(isWithinDeliveryRadius(5, 5)).toBe(true);
    expect(isWithinDeliveryRadius(5.0004, 5)).toBe(true);
    expect(isWithinDeliveryRadius(5.0006, 5)).toBe(false);
    expect(isWithinDeliveryRadius(4.995, 5)).toBe(true);
  });

  it('rejects a missing or non-positive radius', () => {
    expect(isWithinDeliveryRadius(1, 0)).toBe(false);
    expect(isWithinDeliveryRadius(Number.NaN, 5)).toBe(false);
    expect(isWithinDeliveryRadius(1, Number.POSITIVE_INFINITY)).toBe(false);
  });
});
