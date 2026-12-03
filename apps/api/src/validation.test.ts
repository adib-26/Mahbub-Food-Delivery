import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { formatZodError, isZodError } from './validation';

describe('Zod 4 validation errors', () => {
  const schema = z.object({
    email: z.string().trim().toLowerCase().pipe(z.email()),
    quantity: z.number().int().min(1),
  });

  it('detects ZodError with instanceof, not the error name string', () => {
    const failure = schema.safeParse({ email: 'not-an-email', quantity: 0 });
    expect(failure.success).toBe(false);
    if (failure.success) return;
    expect(isZodError(failure.error)).toBe(true);
    expect(isZodError(new Error('ZodError'))).toBe(false);
  });

  it('formats field errors with flattenError and omits raw issue objects', () => {
    const failure = schema.safeParse({ email: 'not-an-email', quantity: 0 });
    expect(failure.success).toBe(false);
    if (failure.success) return;

    const formatted = formatZodError(failure.error);
    expect(formatted.error).toMatch(/^Invalid request:/);
    expect(formatted.error).toContain('email');
    expect(formatted.error).toContain('quantity');
    expect(formatted.details).toEqual(z.flattenError(failure.error));
    expect(formatted.details.fieldErrors.email?.length).toBeGreaterThan(0);
    expect(formatted.details.fieldErrors.quantity?.length).toBeGreaterThan(0);
    expect(formatted).not.toHaveProperty('issues');
  });

  it('includes top-level form errors when the payload is the wrong type', () => {
    const failure = schema.safeParse(['not', 'an', 'object']);
    expect(failure.success).toBe(false);
    if (failure.success) return;

    const formatted = formatZodError(failure.error);
    expect(formatted.details.formErrors.length).toBeGreaterThan(0);
    expect(formatted.error).toContain(formatted.details.formErrors[0]);
  });
});
