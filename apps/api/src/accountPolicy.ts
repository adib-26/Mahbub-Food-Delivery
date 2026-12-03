import crypto from 'node:crypto';

export const requiredRiderDocumentTypes = [
  'NATIONAL_ID',
  'DRIVING_LICENSE',
  'VEHICLE_REGISTRATION',
  'INSURANCE',
] as const;
export type RiderDocumentType = (typeof requiredRiderDocumentTypes)[number];
const riderDocumentsRequiringExpiry = new Set<RiderDocumentType>([
  'DRIVING_LICENSE',
  'VEHICLE_REGISTRATION',
  'INSURANCE',
]);

const riderDocumentLabels: Record<RiderDocumentType, string> = {
  NATIONAL_ID: 'National ID',
  DRIVING_LICENSE: 'Driving licence',
  VEHICLE_REGISTRATION: 'Vehicle registration',
  INSURANCE: 'Insurance',
};

export class EmailNotVerifiedError extends Error {
  constructor(
    message = 'Verify your email before you can place orders, manage a restaurant, submit rider documents, or turn on WhatsApp.',
  ) {
    super(message);
    this.name = 'EmailNotVerifiedError';
  }
}

export function malaysiaDate(at = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kuala_Lumpur',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

export function couponLimitError(input: {
  perCustomerLimit: number;
  maxRedemptions: number | null;
  customerRedemptions: number;
  totalRedemptions: number;
}) {
  if (input.customerRedemptions >= input.perCustomerLimit) return 'You have already used this coupon.';
  if (input.maxRedemptions !== null && input.totalRedemptions >= input.maxRedemptions)
    return 'This coupon has reached its redemption limit.';
  return undefined;
}

export function riderDocumentExpiryError(
  document: { documentType: string; expiresAt?: string | null },
  today = malaysiaDate(),
) {
  const type = document.documentType as RiderDocumentType;
  const label = riderDocumentLabels[type] || 'This document';
  if (riderDocumentsRequiringExpiry.has(type) && !document.expiresAt) return `${label} needs an expiry date.`;
  if (document.expiresAt && document.expiresAt < today)
    return `${label} expired on ${document.expiresAt}. Upload a current document.`;
  return undefined;
}

export function riderDocumentSetError(
  documents: Array<{ documentType: string; expiresAt?: string | null; status?: string }>,
  today = malaysiaDate(),
) {
  const usable = documents.filter((document) => document.status !== 'REJECTED');
  const byType = new Map(usable.map((document) => [document.documentType, document]));
  const missing = requiredRiderDocumentTypes.filter((type) => !byType.has(type));
  if (missing.length) {
    return `Upload these documents before verification can be reviewed: ${missing.map((type) => riderDocumentLabels[type]).join(', ')}.`;
  }
  for (const type of requiredRiderDocumentTypes) {
    const error = riderDocumentExpiryError({ documentType: type, expiresAt: byType.get(type)?.expiresAt }, today);
    if (error) return error;
  }
  return undefined;
}

export function hashWhatsAppCode(code: string, secret: string) {
  return crypto.createHash('sha256').update(`mahbub:whatsapp-code:v1\n${secret}\n${code}`).digest('hex');
}

export function generateWhatsAppCode() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

export function whatsAppCodeMatches(code: string, hash: string, secret: string) {
  const expected = Buffer.from(hashWhatsAppCode(code, secret));
  const provided = Buffer.from(hash);
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}
