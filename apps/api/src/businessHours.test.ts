import { describe, expect, it } from 'vitest';
import { isRestaurantWithinBusinessHours, malaysiaMinuteOfDay } from './businessHours';

const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;

function hours(
  overrides: Partial<Record<(typeof weekdays)[number], { open: string; close: string; closed?: boolean }>> = {},
) {
  return Object.fromEntries(
    weekdays.map((day) => [day, overrides[day] ?? { open: '09:00', close: '17:00', closed: false }]),
  );
}

/** Malaysia has no DST, so +08:00 is Asia/Kuala_Lumpur. */
function atMalaysia(localDateTime: string) {
  return new Date(`${localDateTime}+08:00`);
}

describe('isRestaurantWithinBusinessHours', () => {
  it('uses Malaysia time, not the server UTC clock', () => {
    const schedule = hours();
    // Wednesday 16:30 UTC is Thursday 00:30 in Malaysia — after the 17:00 close.
    expect(isRestaurantWithinBusinessHours(schedule, new Date('2026-12-02T16:30:00.000Z'))).toBe(false);
    // Wednesday 00:30 UTC is Wednesday 08:30 UTC+8 — still closed.
    expect(isRestaurantWithinBusinessHours(schedule, new Date('2026-12-02T00:30:00.000Z'))).toBe(false);
    // Wednesday 01:30 UTC is Wednesday 09:30 in Malaysia — open.
    expect(isRestaurantWithinBusinessHours(schedule, new Date('2026-12-02T01:30:00.000Z'))).toBe(true);
  });

  it('treats the close time as exclusive and the open time as inclusive', () => {
    const schedule = hours({ Thursday: { open: '09:00', close: '17:00' } });
    expect(isRestaurantWithinBusinessHours(schedule, atMalaysia('2026-12-03T09:00:00'))).toBe(true);
    expect(isRestaurantWithinBusinessHours(schedule, atMalaysia('2026-12-03T16:59:00'))).toBe(true);
    expect(isRestaurantWithinBusinessHours(schedule, atMalaysia('2026-12-03T17:00:00'))).toBe(false);
  });

  it('keeps overnight hours open after midnight on the following Malaysia day', () => {
    const schedule = hours({
      Friday: { open: '22:00', close: '02:00' },
      Saturday: { open: '10:00', close: '16:00' },
    });
    expect(isRestaurantWithinBusinessHours(schedule, atMalaysia('2026-12-04T21:59:00'))).toBe(false);
    expect(isRestaurantWithinBusinessHours(schedule, atMalaysia('2026-12-04T22:00:00'))).toBe(true);
    expect(isRestaurantWithinBusinessHours(schedule, atMalaysia('2026-12-05T01:59:00'))).toBe(true);
    expect(isRestaurantWithinBusinessHours(schedule, atMalaysia('2026-12-05T02:00:00'))).toBe(false);
    expect(isRestaurantWithinBusinessHours(schedule, atMalaysia('2026-12-05T10:00:00'))).toBe(true);
  });

  it('lets Friday overnight hours continue into Saturday morning even when Saturday is marked closed', () => {
    const schedule = hours({
      Friday: { open: '22:00', close: '02:00' },
      Saturday: { open: '09:00', close: '17:00', closed: true },
    });
    expect(isRestaurantWithinBusinessHours(schedule, atMalaysia('2026-12-05T01:00:00'))).toBe(true);
    expect(isRestaurantWithinBusinessHours(schedule, atMalaysia('2026-12-05T10:00:00'))).toBe(false);
  });

  it('wraps overnight hours from Sunday into Monday morning', () => {
    const schedule = hours({
      Sunday: { open: '20:00', close: '01:30' },
      Monday: { open: '11:00', close: '18:00' },
    });
    expect(isRestaurantWithinBusinessHours(schedule, atMalaysia('2026-12-07T01:00:00'))).toBe(true);
    expect(isRestaurantWithinBusinessHours(schedule, atMalaysia('2026-12-07T01:30:00'))).toBe(false);
  });

  it('treats an ICU midnight hour of 24 as 00:00', () => {
    expect(malaysiaMinuteOfDay('24', '00')).toBe(0);
    expect(malaysiaMinuteOfDay('24', '30')).toBeUndefined();
    expect(malaysiaMinuteOfDay('00', '00')).toBe(0);
  });

  it('rejects closed, missing, or malformed schedules', () => {
    expect(isRestaurantWithinBusinessHours(undefined, atMalaysia('2026-12-03T12:00:00'))).toBe(false);
    expect(
      isRestaurantWithinBusinessHours(
        hours({ Thursday: { open: '09:00', close: '17:00', closed: true } }),
        atMalaysia('2026-12-03T12:00:00'),
      ),
    ).toBe(false);
    expect(
      isRestaurantWithinBusinessHours(
        hours({ Thursday: { open: '09:00', close: '09:00' } }),
        atMalaysia('2026-12-03T09:00:00'),
      ),
    ).toBe(false);
    expect(
      isRestaurantWithinBusinessHours(
        { Thursday: { open: '9:00', close: '17:00' } },
        atMalaysia('2026-12-03T12:00:00'),
      ),
    ).toBe(false);
  });
});
