import path from 'node:path';
import { Pool, PoolClient } from 'pg';
import dotenv from 'dotenv';

// Workspace npm scripts run from apps/api, while Docker injects variables directly.
// Load both the local workspace file (if present) and the repository-root .env.
dotenv.config();
dotenv.config({ path: path.resolve(process.cwd(), '../../.env'), override: false });
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Math.max(1, Number(process.env.DATABASE_POOL_MAX) || 20),
  idleTimeoutMillis: Math.max(1_000, Number(process.env.DATABASE_IDLE_TIMEOUT_MS) || 30_000),
  connectionTimeoutMillis: Math.max(1_000, Number(process.env.DATABASE_CONNECTION_TIMEOUT_MS) || 5_000),
  ssl: process.env.NODE_ENV === 'production'
    ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' }
    : undefined,
});
pool.on('error', (error) => console.error(JSON.stringify({ level: 'error', event: 'database_pool_error', error: error.message })));
export async function tx<T>(fn: (client: PoolClient) => Promise<T>) { const c = await pool.connect(); try { await c.query('BEGIN'); const value = await fn(c); await c.query('COMMIT'); return value; } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } }
