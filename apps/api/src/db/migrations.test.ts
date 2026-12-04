import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MIGRATION_ADVISORY_LOCK, applyVersionedMigrations, listMigrationFiles, pendingMigrations } from './migrations';

describe('versioned migrations', () => {
  it('lists the baseline schema once, in order', () => {
    expect(listMigrationFiles()).toEqual([
      '001_schema.sql',
      '002_refunds_and_disputes.sql',
      '003_cancellation_requests.sql',
      '004_customer_cancellations.sql',
    ]);
    expect(pendingMigrations(['001_schema.sql', '002_next.sql'], new Set(['001_schema.sql']))).toEqual([
      '002_next.sql',
    ]);
  });

  it('holds an advisory lock and applies each SQL file only once', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mahbub-migrations-'));
    fs.writeFileSync(path.join(directory, '001_a.sql'), 'SELECT 1');
    fs.writeFileSync(path.join(directory, '002_b.sql'), 'SELECT 2');
    const queries: string[] = [];
    const applied = new Set<string>();
    const client = {
      query: vi.fn(async (text: string, params?: unknown[]) => {
        queries.push(text);
        if (text.includes('SELECT version FROM schema_migrations')) {
          return { rows: [...applied].map((version) => ({ version })) };
        }
        if (text.startsWith('INSERT INTO schema_migrations')) applied.add(String(params?.[0]));
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const pool = { connect: async () => client };
    const read = vi
      .spyOn(fs, 'readdirSync')
      .mockReturnValue(['002_b.sql', '001_a.sql'] as unknown as ReturnType<typeof fs.readdirSync>);
    const readFile = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor) => {
      const name = path.basename(String(file));
      if (name === '001_a.sql') return 'SELECT 1';
      if (name === '002_b.sql') return 'SELECT 2';
      return fs.readFileSync(file);
    }) as typeof fs.readFileSync);

    try {
      await applyVersionedMigrations(pool);
      await applyVersionedMigrations(pool);
    } finally {
      read.mockRestore();
      readFile.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }

    expect(queries[0]).toBe('SELECT pg_advisory_lock($1::integer)');
    expect(client.query.mock.calls[0][1]).toEqual([MIGRATION_ADVISORY_LOCK]);
    expect(queries.filter((query) => query === 'SELECT 1')).toHaveLength(1);
    expect(queries.filter((query) => query === 'SELECT 2')).toHaveLength(1);
    expect(queries.at(-1)).toBe('SELECT pg_advisory_unlock($1::integer)');
    expect(applied).toEqual(new Set(['001_a.sql', '002_b.sql']));
  });
});
