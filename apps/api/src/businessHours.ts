export const restaurantDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;

const malaysiaBusinessClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kuala_Lumpur',
  weekday: 'long',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function businessWindowMinutes(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const window = value as { open?: unknown; close?: unknown; closed?: unknown };
  if (window.closed === true || typeof window.open !== 'string' || typeof window.close !== 'string') return undefined;
  const open = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(window.open);
  const close = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(window.close);
  if (!open || !close) return undefined;
  return { open: Number(open[1]) * 60 + Number(open[2]), close: Number(close[1]) * 60 + Number(close[2]) };
}

/** Some ICU builds report midnight as hour 24. Treat that as 00:00 so overnight hours stay open. */
export function malaysiaMinuteOfDay(hour: string | undefined, minute: string | undefined) {
  const parsedHour = Number(hour);
  const parsedMinute = Number(minute);
  if (!Number.isInteger(parsedHour) || !Number.isInteger(parsedMinute)) return undefined;
  const normalizedHour = parsedHour === 24 && parsedMinute === 0 ? 0 : parsedHour;
  if (normalizedHour < 0 || normalizedHour > 23 || parsedMinute < 0 || parsedMinute > 59) return undefined;
  return normalizedHour * 60 + parsedMinute;
}

export function isRestaurantWithinBusinessHours(businessHours: unknown, at = new Date()) {
  if (!businessHours || typeof businessHours !== 'object' || Array.isArray(businessHours)) return false;
  const parts = Object.fromEntries(malaysiaBusinessClock.formatToParts(at).map(({ type, value }) => [type, value]));
  const dayIndex = restaurantDays.indexOf(parts.weekday as (typeof restaurantDays)[number]);
  const currentMinute = malaysiaMinuteOfDay(parts.hour, parts.minute);
  if (dayIndex < 0 || currentMinute === undefined) return false;
  const schedule = businessHours as Record<string, unknown>;
  const today = businessWindowMinutes(schedule[restaurantDays[dayIndex]]);
  if (today && today.open > today.close && currentMinute >= today.open) return true;

  const previousDay = restaurantDays[(dayIndex + restaurantDays.length - 1) % restaurantDays.length];
  const previous = businessWindowMinutes(schedule[previousDay]);
  if (previous && previous.open > previous.close && currentMinute < previous.close) return true;
  if (!today || today.open >= today.close) return false;
  return currentMinute >= today.open && currentMinute < today.close;
}
