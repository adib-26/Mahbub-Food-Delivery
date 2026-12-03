import { z } from 'zod';

export function isZodError(error: unknown): error is z.ZodError {
  return error instanceof z.ZodError;
}

/** Compact 400 body using Zod 4's flattenError, without leaking raw issue objects. */
export function formatZodError(error: z.ZodError) {
  const details = z.flattenError(error);
  const fieldErrors = details.fieldErrors as Record<string, string[] | undefined>;
  const fieldMessages = Object.entries(fieldErrors).flatMap(([field, messages]) =>
    (messages ?? []).map((message) => `${field}: ${message}`),
  );
  const summary = [...details.formErrors, ...fieldMessages].join('; ') || 'Please check the submitted fields.';
  return {
    error: `Invalid request: ${summary}`,
    details,
  };
}
