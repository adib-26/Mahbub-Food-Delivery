import { z } from 'zod';

export const pageLimitSchema = z.coerce.number().int().min(1).max(50).default(24);

export function encodeCursor(value: { name: string; id: string }) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | undefined) {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { name?: unknown; id?: unknown };
    if (typeof parsed.name !== 'string' || !z.uuid().safeParse(parsed.id).success) return undefined;
    return { name: parsed.name, id: parsed.id };
  } catch {
    return undefined;
  }
}

export function pageAfter<T>(rows: T[], limit: number, cursorFor: (row: T) => { name: string; id: string }) {
  const page = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? encodeCursor(cursorFor(page[page.length - 1])) : null;
  return { page, nextCursor };
}
