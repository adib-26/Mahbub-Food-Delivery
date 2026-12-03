import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

type Queryable = {
  query(text: string, values?: unknown[]): Promise<{ rowCount: number | null }>;
};

/** Removes used auth tokens and tokens that expired more than a day ago. */
export async function deleteStaleAuthTokens(db: Queryable) {
  const deleted = await db.query(
    `DELETE FROM auth_tokens
     WHERE (consumed_at IS NOT NULL AND consumed_at < now() - interval '7 days')
        OR (expires_at < now() - interval '1 day')`,
  );
  return deleted.rowCount || 0;
}

async function walk(directory: string, visit: (file: string) => Promise<void>) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) await walk(target, visit);
    else await visit(target);
  }
}

/** Removes half-written uploads left behind when the API stops mid-write. */
export async function sweepAbandonedUploads(root: string, olderThanMs = 60 * 60 * 1000, now = Date.now()) {
  let removed = 0;
  await walk(root, async (file) => {
    if (!file.endsWith('.tmp')) return;
    const info = await stat(file);
    if (now - info.mtimeMs < olderThanMs) return;
    await rm(file, { force: true });
    removed += 1;
  });
  return removed;
}
