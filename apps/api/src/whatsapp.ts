export type VonageWhatsAppResult = { messageId: string | null };

const defaultSandboxUrl = 'https://messages-sandbox.nexmo.com/v1/messages';
const defaultSandboxFrom = '14157386102';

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

export async function sendNotificationWhatsApp(to: string, title: string, message: string): Promise<VonageWhatsAppResult> {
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

  const payload = (await response.json().catch(() => null)) as
    | { message_uuid?: string; title?: string; detail?: string; error_title?: string; invalid_parameters?: Array<{ name?: string; reason?: string }> }
    | null;

  if (!response.ok) {
    const parameter = payload?.invalid_parameters?.map((item) => item.reason || item.name).filter(Boolean).join('; ');
    throw new WhatsAppDeliveryError(
      payload?.detail || payload?.title || payload?.error_title || parameter || `Vonage WhatsApp sandbox returned ${response.status}`,
    );
  }

  return { messageId: payload?.message_uuid || null };
}
