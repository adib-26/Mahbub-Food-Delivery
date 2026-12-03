import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor, pageAfter } from './pagination';

describe('restaurant cursors', () => {
  it('round-trips a name and id and rejects a malformed cursor', () => {
    const cursor = encodeCursor({ name: 'Mahbub Bistro', id: '11111111-1111-4111-8111-111111111111' });
    expect(decodeCursor(cursor)).toEqual({ name: 'Mahbub Bistro', id: '11111111-1111-4111-8111-111111111111' });
    expect(decodeCursor('not-a-cursor')).toBeUndefined();
  });

  it('returns the next cursor only when another row remains', () => {
    const rows = [
      { name: 'A', id: '11111111-1111-4111-8111-111111111111' },
      { name: 'B', id: '22222222-2222-4222-8222-222222222222' },
    ];
    expect(pageAfter(rows, 1, (row) => row).nextCursor).toBeTruthy();
    expect(pageAfter(rows, 2, (row) => row).nextCursor).toBeNull();
  });
});
