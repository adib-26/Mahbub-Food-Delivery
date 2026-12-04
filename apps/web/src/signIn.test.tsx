import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';

beforeEach(() => {
  window.history.pushState({}, '', '/');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError('offline');
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('sign-in screens', () => {
  it('offers to try again, instead of asking to sign in, when the account API cannot be reached', async () => {
    render(<App />);
    expect(await screen.findByRole('heading', { name: /can’t reach mahbub/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /try again/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /sign in as customer/i })).toBeNull();
  });

  it('shows the authority sign-in form on its public page', async () => {
    window.history.pushState({}, '', '/authority/login');
    render(<App />);
    expect(await screen.findByRole('heading', { name: /authority sign in/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /sign in to authority/i })).toBeTruthy();
  });
});
