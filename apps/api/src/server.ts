import crypto from 'node:crypto';
import path from 'node:path';
import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { expireStalePendingOrders, handleStripeWebhook, router } from './routes';
import { pool } from './db';

dotenv.config();
dotenv.config({ path: path.resolve(process.cwd(), '../../.env'), override: false });

const app = express();
app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);
app.use(helmet());
const allowedOrigins = (process.env.APP_URL || 'http://localhost:5173').split(',').map((origin) => origin.trim()).filter(Boolean);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error('Origin is not allowed by CORS'));
  },
}));
app.use((req, res, next) => {
  const requestId = crypto.randomUUID();
  const startedAt = process.hrtime.bigint();
  res.setHeader('X-Request-Id', requestId);
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    console.info(JSON.stringify({ level: 'info', event: 'http_request', requestId, method: req.method, path: req.path, status: res.statusCode, durationMs: Math.round(durationMs * 10) / 10 }));
  });
  next();
});

type RateBucket = { count: number; resetAt: number };
const rateBuckets = new Map<string, RateBucket>();
function rateLimit({ windowMs, max, scope }: { windowMs: number; max: number; scope: string }) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const now = Date.now();
    const key = `${scope}:${req.ip}`;
    const bucket = rateBuckets.get(key);
    const active = !bucket || bucket.resetAt <= now ? { count: 0, resetAt: now + windowMs } : bucket;
    active.count += 1;
    rateBuckets.set(key, active);
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, max - active.count)));
    res.setHeader('RateLimit-Reset', String(Math.ceil(active.resetAt / 1000)));
    if (active.count > max) return res.status(429).json({ error: 'Too many requests. Please wait a moment and try again.' });
    next();
  };
}

const cleanupRateBuckets = setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) if (bucket.resetAt <= now) rateBuckets.delete(key);
}, 60_000);
cleanupRateBuckets.unref();
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), (req, res) => {
  void handleStripeWebhook(req, res);
});
app.use(express.json({ limit: '3mb' }));
app.use('/api/auth', rateLimit({ scope: 'auth', windowMs: 15 * 60_000, max: Number(process.env.AUTH_RATE_LIMIT_MAX || 30) }));
app.use('/api', rateLimit({ scope: 'api', windowMs: 60_000, max: Number(process.env.API_RATE_LIMIT_MAX || 240) }));
app.get('/health', (_, res) => res.json({ status: 'ok' }));
app.get('/ready', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    return res.json({ status: 'ready' });
  } catch (error) {
    console.error(JSON.stringify({ level: 'error', event: 'readiness_failed', error: error instanceof Error ? error.message : 'Database unavailable' }));
    return res.status(503).json({ status: 'unavailable' });
  }
});
app.use('/api', router);
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  if (err?.code === '23505') return res.status(409).json({ error: 'This record already exists' });
  if (err?.name === 'ZodError') {
    const details = Array.isArray(err.issues)
      ? err.issues.map((issue: { path?: Array<string | number>; message?: string }) => `${issue.path?.length ? issue.path.join('.') : 'request'}: ${issue.message || 'Invalid value'}`).join('; ')
      : 'Please check the submitted fields.';
    return res.status(400).json({ error: `Invalid request: ${details}`, details: err.issues });
  }
  res.status(500).json({ error: 'Internal server error' });
});

async function cancelExpiredPendingOrders() {
  try {
    const cancelled = await expireStalePendingOrders();
    if (cancelled) console.info(`Automatically cancelled ${cancelled} expired pending order(s).`);
  } catch (error) {
    console.error('Unable to cancel expired pending orders', error);
  }
}

void cancelExpiredPendingOrders();
const pendingOrderExpiryJob = setInterval(() => void cancelExpiredPendingOrders(), 15 * 60 * 1000);
pendingOrderExpiryJob.unref();

const port = Number(process.env.PORT || 4000);
const server = app.listen(port, () => console.log(JSON.stringify({ level: 'info', event: 'api_started', port })));

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(JSON.stringify({ level: 'info', event: 'shutdown_started', signal }));
  server.close(async () => {
    try {
      await pool.end();
      console.info(JSON.stringify({ level: 'info', event: 'shutdown_complete' }));
      process.exit(0);
    } catch (error) {
      console.error(JSON.stringify({ level: 'error', event: 'shutdown_failed', error: error instanceof Error ? error.message : 'Unknown error' }));
      process.exit(1);
    }
  });
  setTimeout(() => process.exit(1), Number(process.env.SHUTDOWN_TIMEOUT_MS || 15_000)).unref();
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
