import crypto from 'node:crypto';
import path from 'node:path';
import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { assertAuthSecretsConfigured } from './auth';
import { filesRouter } from './files';
import { expireStalePendingOrders, handleStripeWebhook, retryPendingStripeRefunds, router } from './routes';
import { pool } from './db';
import { checkStorage, ImageInputError } from './storage';
import { isStripeConfigured, isStripeWebhookConfigured } from './stripe';

dotenv.config();
dotenv.config({ path: path.resolve(process.cwd(), '../../.env'), override: false });
assertAuthSecretsConfigured();
if (isStripeConfigured() && !isStripeWebhookConfigured()) {
  // Without the webhook, a payment is only recorded if the customer's browser returns to
  // the success page. Closing the tab early leaves a paid order unconfirmed.
  console.warn(JSON.stringify({ level: 'warn', event: 'stripe_webhook_not_configured', message: 'STRIPE_SECRET_KEY is set but STRIPE_WEBHOOK_SECRET is not. Configure the webhook so payments are confirmed even if the customer closes the tab.' }));
}

class CorsOriginError extends Error {}

const app = express();
app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);
app.use(helmet());
const allowedOrigins = (process.env.APP_URL || 'http://localhost:5173').split(',').map((origin) => origin.trim()).filter(Boolean);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new CorsOriginError('Origin is not allowed by CORS'));
  },
  // Lets the web app send and receive the HttpOnly refresh-token cookie on /api/auth calls.
  credentials: true,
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
// Throttle before parsing so rejected requests never cost a full JSON parse.
const signInRateLimit = rateLimit({ scope: 'auth', windowMs: 15 * 60_000, max: Number(process.env.AUTH_RATE_LIMIT_MAX || 30) });
// Session renewal runs on every page load and every 15 minutes per open tab, and only works
// with a valid refresh cookie. It counts toward the general API limit, not the sign-in limit.
app.use('/api/auth', (req, res, next) => (req.path === '/refresh' || req.path === '/logout' ? next() : signInRateLimit(req, res, next)));
app.use('/api', rateLimit({ scope: 'api', windowMs: 60_000, max: Number(process.env.API_RATE_LIMIT_MAX || 240) }));
app.use(express.json({ limit: '3mb' }));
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
// Stored images. Outside /api so image-heavy pages do not use up the API rate limit.
app.use('/files', filesRouter);
app.use('/api', router);
// PostgreSQL codes for malformed input that reached a query (for example a non-UUID
// route parameter or an impossible date). These are client errors, not server faults.
const invalidInputPgCodes = new Set(['22P02', '22007', '22008', '22003']);
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof CorsOriginError) return res.status(403).json({ error: 'This origin is not allowed to call the Mahbub API.' });
  // body-parser errors (malformed JSON, payload too large, bad charset) carry a 4xx status.
  if (typeof err?.status === 'number' && err.status >= 400 && err.status < 500 && typeof err?.type === 'string') {
    const message = err.type === 'entity.too.large'
      ? 'The request is too large. Use smaller images (under about 1 MB each).'
      : err.type === 'entity.parse.failed'
        ? 'The request body is not valid JSON.'
        : 'The request could not be read.';
    return res.status(err.status).json({ error: message });
  }
  if (err?.name === 'ZodError') {
    const details = Array.isArray(err.issues)
      ? err.issues.map((issue: { path?: Array<string | number>; message?: string }) => `${issue.path?.length ? issue.path.join('.') : 'request'}: ${issue.message || 'Invalid value'}`).join('; ')
      : 'Please check the submitted fields.';
    return res.status(400).json({ error: `Invalid request: ${details}`, details: err.issues });
  }
  if (invalidInputPgCodes.has(err?.code)) return res.status(400).json({ error: 'Invalid request: one of the identifiers or values is malformed.' });
  if (err instanceof ImageInputError) return res.status(err.status).json({ error: err.message });
  console.error(err);
  if (err?.code === '23505') return res.status(409).json({ error: 'This record already exists' });
  res.status(500).json({ error: 'Internal server error' });
});

async function cancelExpiredPendingOrders() {
  try {
    const cancelled = await expireStalePendingOrders();
    if (cancelled) console.info(`Automatically cancelled ${cancelled} expired pending order(s).`);
  } catch (error) {
    console.error('Unable to cancel expired pending orders', error);
  }
  try {
    // Refunds that failed earlier (for example while Stripe was unreachable) are retried here.
    await retryPendingStripeRefunds();
  } catch (error) {
    console.error('Unable to retry pending Stripe refunds', error);
  }
}

void cancelExpiredPendingOrders();
const pendingOrderExpiryJob = setInterval(() => void cancelExpiredPendingOrders(), 15 * 60 * 1000);
pendingOrderExpiryJob.unref();

const port = Number(process.env.PORT || 4000);
let server: ReturnType<typeof app.listen> | undefined;
// Refuse to start with storage the API cannot use (unknown driver, missing bucket, or an
// upload directory it cannot write), instead of failing on the first image upload.
checkStorage()
  .then((storageInfo) => {
    console.info(JSON.stringify({ level: 'info', event: 'storage_ready', ...storageInfo }));
    server = app.listen(port, () => console.log(JSON.stringify({ level: 'info', event: 'api_started', port })));
  })
  .catch((error) => {
    console.error(JSON.stringify({ level: 'error', event: 'storage_unavailable', error: error instanceof Error ? error.message : 'Unknown error' }));
    process.exit(1);
  });

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(JSON.stringify({ level: 'info', event: 'shutdown_started', signal }));
  const closeDatabase = async () => {
    try {
      await pool.end();
      console.info(JSON.stringify({ level: 'info', event: 'shutdown_complete' }));
      process.exit(0);
    } catch (error) {
      console.error(JSON.stringify({ level: 'error', event: 'shutdown_failed', error: error instanceof Error ? error.message : 'Unknown error' }));
      process.exit(1);
    }
  };
  if (server) server.close(() => void closeDatabase());
  else void closeDatabase();
  setTimeout(() => process.exit(1), Number(process.env.SHUTDOWN_TIMEOUT_MS || 15_000)).unref();
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
