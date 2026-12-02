import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertAuthSecretsConfigured } from './auth';

describe('assertAuthSecretsConfigured', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('allows development to use local fallback secrets', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('JWT_ACCESS_SECRET', '');
    vi.stubEnv('JWT_REFRESH_SECRET', '');

    expect(() => assertAuthSecretsConfigured()).not.toThrow();
  });

  it('rejects missing production secrets', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('JWT_ACCESS_SECRET', '');
    vi.stubEnv('JWT_REFRESH_SECRET', '');

    expect(() => assertAuthSecretsConfigured()).toThrow(/Production requires distinct JWT_/);
  });

  it('rejects example placeholders, short values, and reused secrets', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('JWT_ACCESS_SECRET', 'replace-with-a-long-random-secret');
    vi.stubEnv('JWT_REFRESH_SECRET', 'replace-with-another-long-random-secret');
    expect(() => assertAuthSecretsConfigured()).toThrow();

    vi.stubEnv('JWT_ACCESS_SECRET', 'short');
    vi.stubEnv('JWT_REFRESH_SECRET', 'also-short');
    expect(() => assertAuthSecretsConfigured()).toThrow();

    vi.stubEnv('JWT_ACCESS_SECRET', 'a'.repeat(40));
    vi.stubEnv('JWT_REFRESH_SECRET', 'b'.repeat(40));
    expect(() => assertAuthSecretsConfigured()).toThrow();

    vi.stubEnv('JWT_ACCESS_SECRET', 'abcdefghijklmnopqrstuvwxyz0123456789ABCD');
    vi.stubEnv('JWT_REFRESH_SECRET', 'abcdefghijklmnopqrstuvwxyz0123456789ABCD');
    expect(() => assertAuthSecretsConfigured()).toThrow();
  });

  it('accepts distinct, sufficiently long production secrets', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('JWT_ACCESS_SECRET', 'abcdefghijklmnopqrstuvwxyz0123456789ABCD');
    vi.stubEnv('JWT_REFRESH_SECRET', 'EFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789');

    expect(() => assertAuthSecretsConfigured()).not.toThrow();
  });
});
