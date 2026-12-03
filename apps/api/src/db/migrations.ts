import fs from 'node:fs';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';

/** Stable lock id so two migrators cannot apply versions at the same time. */
export const MIGRATION_ADVISORY_LOCK = 748219331;

export type MigrationClient = Pick<PoolClient, 'query' | 'release'>;

export function migrationDirectory() {
  return path.join(__dirname, 'migrations');
}

export function listMigrationFiles(directory = migrationDirectory()) {
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith('.sql'))
    .sort();
}

/** Versions still to apply, in filename order. An applied version is never repeated. */
export function pendingMigrations(files: string[], applied: ReadonlySet<string>) {
  return files.filter((file) => !applied.has(file));
}

export async function applyVersionedMigrations(pool: Pick<Pool, 'connect'>) {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1::integer)', [MIGRATION_ADVISORY_LOCK]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const existing = await client.query<{ version: string }>('SELECT version FROM schema_migrations');
    const applied = new Set(existing.rows.map((row) => row.version));
    const directory = migrationDirectory();
    for (const file of pendingMigrations(listMigrationFiles(directory), applied)) {
      const sql = fs.readFileSync(path.join(directory, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1::integer)', [MIGRATION_ADVISORY_LOCK]);
    } finally {
      client.release();
    }
  }
}
