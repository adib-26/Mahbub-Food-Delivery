import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';

export type VonageWhatsAppResult = { messageId: string | null };

const defaultSandboxUrl = 'https://messages-sandbox.nexmo.com/v1/messages';
const defaultSandboxFrom = '14157386102';
const vonageWebhookMaxAge = '5m';
const vonageWebhookReplayTtlMs = 6 * 60 * 1000;
const vonageWebhookReplayLimit = 10_000;
const vonageWebhookReplays = new Map<string, number>();

export class WhatsAppConfigError extends Error {
  constructor(message = 'Vonage WhatsApp sandbox is not configured; set VONAGE_API_KEY and VONAGE_API_SECRET') {
    super(message);
    this.name = 'WhatsAppConfigError';
  }
}

export class WhatsAppDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WhatsAppDeliveryError';
  }
}

export function toWhatsAppNumber(value: string) {
  const raw = value.trim();
  const digits = raw.replace(/\D/g, '');
  if (!digits) throw new WhatsAppDeliveryError('Enter a WhatsApp number.');

  const countryCode = (process.env.VONAGE_DEFAULT_COUNTRY_CODE || '60').replace(/\D/g, '') || '60';
  let national = digits;
  if (raw.startsWith('00')) national = digits.replace(/^00+/, '');
  else if (raw.startsWith('+')) national = digits;
  else if (digits.startsWith('0')) national = `${countryCode}${digits.slice(1)}`;
  else if (!digits.startsWith(countryCode) && digits.length <= 10) national = `${countryCode}${digits}`;

  if (national.length < 8 || national.length > 15) {
    throw new WhatsAppDeliveryError('Enter a valid WhatsApp number with country code, for example +60 12 345 6789.');
  }
  return national;
}

export function toStoredPhone(value: string) {
  return `+${toWhatsAppNumber(value)}`;
}

function sandboxConfigured() {
  return Boolean(process.env.VONAGE_API_KEY?.trim() && process.env.VONAGE_API_SECRET?.trim());
}

export function isWhatsAppConfigured() {
  return sandboxConfigured();
}

export function isVonageWebhookConfigured() {
  return Boolean(process.env.VONAGE_API_KEY?.trim() && process.env.VONAGE_SIGNATURE_SECRET?.trim());
}

export function resetVonageWebhookReplayCache() {
  vonageWebhookReplays.clear();
}

function rememberVonageJti(jti: string) {
  const now = Date.now();
  for (const [id, expiresAt] of vonageWebhookReplays) {
    if (expiresAt <= now) vonageWebhookReplays.delete(id);
  }
  if (vonageWebhookReplays.size >= vonageWebhookReplayLimit) {
    const oldest = vonageWebhookReplays.keys().next().value;
    if (oldest) vonageWebhookReplays.delete(oldest);
  }
  vonageWebhookReplays.set(jti, now + vonageWebhookReplayTtlMs);
}

function payloadHashMatches(payloadHash: string, rawBody: Buffer | string) {
  const digest = crypto.createHash('sha256').update(rawBody).digest('hex');
  const expected = Buffer.from(digest);
  const provided = Buffer.from(payloadHash.toLowerCase());
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

export type VonageWebhookVerdict = 'valid' | 'duplicate' | 'invalid';

/**
 * Verify the HS256 JWT Vonage sends on Messages API callbacks, then bind it to the
 * raw body via payload_hash. An exact retry of a token already accepted is a duplicate:
 * the body cannot change, because payload_hash is inside the signed token.
 * See https://developer.vonage.com/en/getting-started/concepts/webhooks
 */
export function checkVonageWebhook(authorization: string | undefined, rawBody: Buffer | string): VonageWebhookVerdict {
  const apiKey = process.env.VONAGE_API_KEY?.trim();
  const signatureSecret = process.env.VONAGE_SIGNATURE_SECRET?.trim();
  const match = authorization && /^Bearer\s+(\S+)$/i.exec(authorization);
  if (!apiKey || !signatureSecret || !match) return 'invalid';

  try {
    const claims = jwt.verify(match[1], signatureSecret, {
      algorithms: ['HS256'],
      issuer: 'Vonage',
      maxAge: vonageWebhookMaxAge,
      clockTolerance: 60,
    });
    if (typeof claims === 'string' || claims.api_key !== apiKey) return 'invalid';
    if (typeof claims.jti !== 'string' || !claims.jti) return 'invalid';
    if (typeof claims.payload_hash !== 'string' || !/^[0-9a-f]{64}$/i.test(claims.payload_hash)) return 'invalid';
    if (!payloadHashMatches(claims.payload_hash, rawBody)) return 'invalid';

    const replayExpiresAt = vonageWebhookReplays.get(claims.jti);
    if (replayExpiresAt && replayExpiresAt > Date.now()) return 'duplicate';
    rememberVonageJti(claims.jti);
    return 'valid';
  } catch {
    return 'invalid';
  }
}

export function verifyVonageWebhook(authorization: string | undefined, rawBody: Buffer | string) {
  return checkVonageWebhook(authorization, rawBody) === 'valid';
}

const webhookLogValue = (value: unknown, fallback: string) =>
  typeof value === 'string' && value ? value.slice(0, 200) : fallback;

function vonageRawBody(body: unknown) {
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body);
  return Buffer.alloc(0);
}

function handleVonageWebhook(event: 'vonage_whatsapp_inbound' | 'vonage_whatsapp_status') {
  return (req: Request, res: Response) => {
    if (!isVonageWebhookConfigured()) {
      return res.status(503).json({ error: 'Vonage webhook signing is not configured.' });
    }
    const rawBody = vonageRawBody(req.body);
    const verdict = checkVonageWebhook(req.get('authorization'), rawBody);
    if (verdict === 'invalid') return res.status(401).json({ error: 'Invalid Vonage webhook signature.' });
    // Vonage retries until it gets a 2xx. The signed body cannot differ on a retry.
    if (verdict === 'duplicate') return res.status(200).json({ ok: true });
    let payload: Record<string, unknown> = {};
    try {
      if (rawBody.length) {
        const parsed = JSON.parse(rawBody.toString('utf8')) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
      }
    } catch {
      return res.status(400).json({ error: 'Invalid Vonage webhook payload.' });
    }
    if (event === 'vonage_whatsapp_inbound') {
      console.info(
        JSON.stringify({
          level: 'info',
          event,
          from: webhookLogValue(payload.from, 'unknown'),
          text: webhookLogValue(payload.text, webhookLogValue(payload.message_type, 'inbound')),
        }),
      );
    } else {
      console.info(
        JSON.stringify({
          level: 'info',
          event,
          messageId: webhookLogValue(payload.message_uuid ?? payload.messageId, 'unknown'),
          status: webhookLogValue(payload.status, 'unknown'),
        }),
      );
    }
    return res.status(200).json({ ok: true });
  };
}

export const handleVonageInboundWebhook = handleVonageWebhook('vonage_whatsapp_inbound');
export const handleVonageStatusWebhook = handleVonageWebhook('vonage_whatsapp_status');

export async function sendNotificationWhatsApp(
  to: string,
  title: string,
  message: string,
): Promise<VonageWhatsAppResult> {
  const apiKey = process.env.VONAGE_API_KEY?.trim();
  const apiSecret = process.env.VONAGE_API_SECRET?.trim();
  if (!apiKey || !apiSecret) throw new WhatsAppConfigError();

  const url = process.env.VONAGE_MESSAGES_API_URL?.trim() || defaultSandboxUrl;
  const from = (process.env.VONAGE_WHATSAPP_FROM || defaultSandboxFrom).replace(/\D/g, '') || defaultSandboxFrom;
  const destination = toWhatsAppNumber(to);
  const text = `Mahbub · ${title}\n${message}`;
  const credentials = Buffer.from(`${apiKey}:${apiSecret}`).toString('base64');

  const response = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: {
      Authorization: `Basic ${credentials}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: destination,
      channel: 'whatsapp',
      message_type: 'text',
      text,
    }),
  }).catch(() => {
    throw new WhatsAppDeliveryError('The Vonage WhatsApp sandbox did not respond. Try again shortly.');
  });

  const payload = (await response.json().catch(() => null)) as {
    message_uuid?: string;
    title?: string;
    detail?: string;
    error_title?: string;
    invalid_parameters?: Array<{ name?: string; reason?: string }>;
  } | null;

  if (!response.ok) {
    const parameter = payload?.invalid_parameters
      ?.map((item) => item.reason || item.name)
      .filter(Boolean)
      .join('; ');
    throw new WhatsAppDeliveryError(
      payload?.detail ||
        payload?.title ||
        payload?.error_title ||
        parameter ||
        `Vonage WhatsApp sandbox returned ${response.status}`,
    );
  }

  return { messageId: payload?.message_uuid || null };
}
