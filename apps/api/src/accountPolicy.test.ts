import { describe, expect, it } from 'vitest';
import {
  couponLimitError,
  generateWhatsAppCode,
  hashWhatsAppCode,
  malaysiaDate,
  riderDocumentExpiryError,
  riderDocumentSetError,
  whatsAppCodeMatches,
} from './accountPolicy';

describe('couponLimitError', () => {
  it('allows the first use and blocks a second use of a once-per-customer coupon', () => {
    expect(
      couponLimitError({ perCustomerLimit: 1, maxRedemptions: null, customerRedemptions: 0, totalRedemptions: 40 }),
    ).toBeUndefined();
    expect(
      couponLimitError({ perCustomerLimit: 1, maxRedemptions: null, customerRedemptions: 1, totalRedemptions: 41 }),
    ).toMatch(/already used/);
  });

  it('blocks a coupon that has reached its total redemption cap', () => {
    expect(
      couponLimitError({ perCustomerLimit: 1, maxRedemptions: 100, customerRedemptions: 0, totalRedemptions: 100 }),
    ).toMatch(/redemption limit/);
  });
});

describe('rider documents', () => {
  const today = '2026-12-03';
  const complete = [
    { documentType: 'NATIONAL_ID', expiresAt: null },
    { documentType: 'DRIVING_LICENSE', expiresAt: '2027-01-01' },
    { documentType: 'VEHICLE_REGISTRATION', expiresAt: '2027-01-01' },
    { documentType: 'INSURANCE', expiresAt: '2027-01-01' },
  ];

  it('requires the driving licence, registration, and insurance to have a future expiry', () => {
    expect(riderDocumentExpiryError({ documentType: 'DRIVING_LICENSE', expiresAt: null }, today)).toMatch(
      /expiry date/,
    );
    expect(riderDocumentExpiryError({ documentType: 'INSURANCE', expiresAt: '2026-12-02' }, today)).toMatch(/expired/);
    expect(riderDocumentExpiryError({ documentType: 'NATIONAL_ID', expiresAt: null }, today)).toBeUndefined();
    expect(
      riderDocumentExpiryError({ documentType: 'DRIVING_LICENSE', expiresAt: '2026-12-03' }, today),
    ).toBeUndefined();
  });

  it('requires all four document types and ignores rejected copies', () => {
    expect(riderDocumentSetError(complete, today)).toBeUndefined();
    expect(riderDocumentSetError(complete.slice(0, 3), today)).toMatch(/Insurance/);
    expect(
      riderDocumentSetError(
        [...complete.slice(0, 3), { documentType: 'INSURANCE', expiresAt: '2027-01-01', status: 'REJECTED' }],
        today,
      ),
    ).toMatch(/Insurance/);
  });
});

describe('WhatsApp confirmation codes', () => {
  it('hashes a code so the stored value does not match another code', () => {
    const code = generateWhatsAppCode();
    expect(code).toMatch(/^\d{6}$/);
    const hash = hashWhatsAppCode('123456', 'secret');
    expect(whatsAppCodeMatches('123456', hash, 'secret')).toBe(true);
    expect(whatsAppCodeMatches('123457', hash, 'secret')).toBe(false);
    expect(whatsAppCodeMatches('123456', hash, 'other-secret')).toBe(false);
  });
});

describe('malaysiaDate', () => {
  it('uses the Malaysia calendar date', () => {
    expect(malaysiaDate(new Date('2026-12-02T16:30:00.000Z'))).toBe('2026-12-03');
  });
});
