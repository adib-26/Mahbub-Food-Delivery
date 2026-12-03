import { mkdir, mkdtemp, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { deleteStaleAuthTokens, sweepAbandonedUploads } from './maintenance';

describe('deleteStaleAuthTokens', () => {
  it('deletes consumed tokens and tokens that are already expired', async () => {
    let sql = '';
    const removed = await deleteStaleAuthTokens({
      async query(text) {
        sql = text;
        return { rowCount: 3 };
      },
    });
    expect(removed).toBe(3);
    expect(sql).toContain('consumed_at IS NOT NULL');
    expect(sql).toContain("expires_at < now() - interval '1 day'");
  });
});

describe('sweepAbandonedUploads', () => {
  it('removes old temporary upload files and keeps recent ones', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'mahbub-tmp-'));
    const oldFile = path.join(root, 'public', 'photo.tmp');
    const freshFile = path.join(root, 'private', 'proof.tmp');
    await mkdir(path.dirname(oldFile), { recursive: true });
    await mkdir(path.dirname(freshFile), { recursive: true });
    await writeFile(oldFile, 'old');
    await writeFile(freshFile, 'fresh');
    const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(oldFile, past, past);

    const removed = await sweepAbandonedUploads(root, 60 * 60 * 1000);
    expect(removed).toBe(1);
    await expect(import('node:fs/promises').then((fs) => fs.access(oldFile))).rejects.toThrow();
    await expect(import('node:fs/promises').then((fs) => fs.access(freshFile))).resolves.toBeUndefined();
  });
});
