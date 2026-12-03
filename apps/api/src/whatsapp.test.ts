import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkVonageWebhook, resetVonageWebhookReplayCache, verifyVonageWebhook } from './whatsapp';

const apiKey = 'a1b2c3d';
const signatureSecret = 'vonage-signature-secret-value-32chars';
const body = Buffer.from('{"from":"60123456789","message_type":"text","text":"hi"}');

function payloadHash(payload: Buffer | string) {
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function sign(claims: Record<string, unknown>, secret = signatureSecret) {
  return jwt.sign(claims, secret, { algorithm: 'HS256', issuer: 'Vonage' });
}

function bearer(claims: Record<string, unknown>, secret?: string) {
  return `Bearer ${sign(claims, secret)}`;
}

describe('verifyVonageWebhook', () => {
  beforeEach(() => {
    vi.stubEnv('VONAGE_API_KEY', apiKey);
    vi.stubEnv('VONAGE_SIGNATURE_SECRET', signatureSecret);
    resetVonageWebhookReplayCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetVonageWebhookReplayCache();
  });

  it('accepts a Vonage HS256 JWT whose payload_hash matches the raw body', () => {
    const authorization = bearer({
      api_key: apiKey,
      jti: 'c5ba8f24-1a14-4c10-bfdf-3fbe8ce511b5',
      payload_hash: payloadHash(body),
    });
    expect(verifyVonageWebhook(authorization, body)).toBe(true);
  });

  it('rejects a valid JWT attached to a different body', () => {
    const authorization = bearer({
      api_key: apiKey,
      jti: 'replay-body',
      payload_hash: payloadHash(body),
    });
    expect(verifyVonageWebhook(authorization, Buffer.from('{"from":"other"}'))).toBe(false);
  });

  it('rejects unsigned, mistyped, and mis-issued tokens', () => {
    const claims = { api_key: apiKey, jti: 'unsigned', payload_hash: payloadHash(body) };
    expect(verifyVonageWebhook(undefined, body)).toBe(false);
    expect(verifyVonageWebhook(sign(claims), body)).toBe(false);
    expect(verifyVonageWebhook(bearer(claims, 'wrong-secret'), body)).toBe(false);
    expect(verifyVonageWebhook(bearer({ ...claims, api_key: 'someone-else' }), body)).toBe(false);
    expect(verifyVonageWebhook(bearer({ api_key: apiKey, payload_hash: payloadHash(body) }), body)).toBe(false);
    expect(verifyVonageWebhook(bearer({ api_key: apiKey, jti: 'no-hash' }), body)).toBe(false);
  });

  it('rejects a token older than five minutes and a replayed jti', () => {
    const stale = bearer({
      api_key: apiKey,
      jti: 'stale',
      payload_hash: payloadHash(body),
      iat: Math.floor(Date.now() / 1000) - 10 * 60,
    });
    expect(verifyVonageWebhook(stale, body)).toBe(false);

    const freshClaims = { api_key: apiKey, jti: 'once-only', payload_hash: payloadHash(body) };
    const authorization = bearer(freshClaims);
    expect(checkVonageWebhook(authorization, body)).toBe('valid');
    expect(checkVonageWebhook(authorization, body)).toBe('duplicate');
    expect(verifyVonageWebhook(authorization, body)).toBe(false);
  });
});
