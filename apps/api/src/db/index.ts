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
  ssl:
    process.env.NODE_ENV === 'production'
      ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' }
      : undefined,
});
pool.on('error', (error) =>
  console.error(JSON.stringify({ level: 'error', event: 'database_pool_error', error: error.message })),
);
export async function tx<T>(fn: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  // A truthy value passed to release() destroys the connection instead of returning a
  // client with an aborted transaction to the pool.
  let brokenConnection: Error | undefined;
  try {
    await client.query('BEGIN');
    const value = await fn(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      brokenConnection = rollbackError instanceof Error ? rollbackError : new Error('ROLLBACK failed');
      console.error(
        JSON.stringify({ level: 'error', event: 'transaction_rollback_failed', error: brokenConnection.message }),
      );
    }
    // Always surface the original failure; it is what the route maps to a response.
    throw error;
  } finally {
    client.release(brokenConnection);
  }
}
