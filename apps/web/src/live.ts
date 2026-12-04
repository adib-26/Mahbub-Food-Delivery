import { useEffect, useRef } from 'react';

/**
 * Calls `callback` every `intervalMs`. By default it pauses while the tab is hidden and
 * runs once as soon as the tab is visible again, so a phone that wakes up shows fresh data.
 * A call that is still running is never started twice.
 */
export function usePolling(
  callback: () => unknown,
  intervalMs: number,
  { enabled = true, pauseWhenHidden = true }: { enabled?: boolean; pauseWhenHidden?: boolean } = {},
) {
  const callbackRef = useRef(callback);
  useEffect(() => {
    callbackRef.current = callback;
  });

  useEffect(() => {
    if (!enabled) return;
    let timer: number | undefined;
    let running = false;
    const tick = async () => {
      if (running || (pauseWhenHidden && document.visibilityState === 'hidden')) return;
      running = true;
      try {
        await callbackRef.current();
      } catch {
        /* Callers show their own errors. */
      } finally {
        running = false;
      }
    };
    const stop = () => {
      if (timer !== undefined) window.clearInterval(timer);
      timer = undefined;
    };
    const start = () => {
      stop();
      timer = window.setInterval(() => void tick(), intervalMs);
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void tick();
        start();
      } else if (pauseWhenHidden) {
        stop();
      }
    };
    start();
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [intervalMs, enabled, pauseWhenHidden]);
}

type AudioContextConstructor = typeof AudioContext;
let alertAudio: AudioContext | null = null;

/** Browsers only allow sound after a user gesture. Call this from a click handler. */
export function unlockAlertSound() {
  const Context: AudioContextConstructor | undefined =
    window.AudioContext || (window as unknown as { webkitAudioContext?: AudioContextConstructor }).webkitAudioContext;
  if (!Context) return false;
  alertAudio = alertAudio || new Context();
  void alertAudio.resume().catch(() => undefined);
  return true;
}

/** A short two-note chime for new orders. Silent until unlockAlertSound has run. */
export function playAlertChime() {
  const context = alertAudio;
  if (!context || context.state !== 'running') return;
  const start = context.currentTime;
  [784, 1046.5].forEach((frequency, index) => {
    const offset = start + index * 0.2;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, offset);
    gain.gain.exponentialRampToValueAtTime(0.3, offset + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, offset + 0.18);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start(offset);
    oscillator.stop(offset + 0.2);
  });
}

/** Shows a system notification when the user allowed them. Some mobile browsers only allow them from a service worker. */
export function showBrowserNotification(title: string, body: string, tag?: string) {
  if (!('Notification' in window) || window.Notification.permission !== 'granted') return;
  try {
    new window.Notification(title, { body, tag });
  } catch {
    /* Not supported outside a service worker on this browser. */
  }
}

/** Google Maps directions from the device's current location to `destination`. */
export function directionsUrl(destination: {
  latitude?: number | null;
  longitude?: number | null;
  address?: string | null;
}) {
  const url = new URL('https://www.google.com/maps/dir/');
  url.searchParams.set('api', '1');
  const hasCoordinates = typeof destination.latitude === 'number' && typeof destination.longitude === 'number';
  const target = hasCoordinates ? `${destination.latitude},${destination.longitude}` : destination.address?.trim();
  if (!target) return null;
  url.searchParams.set('destination', target);
  url.searchParams.set('travelmode', 'driving');
  return url.toString();
}

/** Straight-line distance in kilometres between two points. */
export function distanceKm(from: { latitude: number; longitude: number }, to: { latitude: number; longitude: number }) {
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const latitudeDelta = toRadians(to.latitude - from.latitude);
  const longitudeDelta = toRadians(to.longitude - from.longitude);
  const a =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(toRadians(from.latitude)) * Math.cos(toRadians(to.latitude)) * Math.sin(longitudeDelta / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** "5 min ago", "2 h 10 min ago". */
export function timeAgo(value: string | Date, now = Date.now()) {
  const minutes = Math.max(0, Math.floor((now - new Date(value).getTime()) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''} ago`;
}

/** "45 min", "1 h 5 min". */
export function durationLabel(milliseconds: number) {
  const minutes = Math.max(0, Math.ceil(milliseconds / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
}

export function isUuid(value: string | null | undefined): value is string {
  return Boolean(value && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value));
}
