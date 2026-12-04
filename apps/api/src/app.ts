import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { trustedAppOrigins } from './config';
import { filesRouter } from './files';
import { handleStripeWebhook, router } from './routes';
import { pool } from './db';
import { ImageInputError } from './storage';
import { rateLimit } from './rateLimit';
import { formatZodError, isZodError } from './validation';
import { handleVonageInboundWebhook, handleVonageStatusWebhook } from './whatsapp';

class CorsOriginError extends Error {}

/** Express app without listening, so tests can call it directly. */
export function createApp() {
  const app = express();
  app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);
  app.use(helmet());
  // API responses carry personal data (orders, addresses, account details), so neither the
  // browser nor a proxy may keep a copy. Stored images under /files set their own caching.
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  // APP_URL entries, plus 127.0.0.1 for localhost and the other way round.
  const allowedOrigins = trustedAppOrigins();
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
        return callback(new CorsOriginError('Origin is not allowed by CORS'));
      },
      // Lets the web app send and receive the HttpOnly refresh-token cookie on /api/auth calls.
      credentials: true,
    }),
  );
  app.use((req, res, next) => {
    const requestId = crypto.randomUUID();
    const startedAt = process.hrtime.bigint();
    res.setHeader('X-Request-Id', requestId);
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      console.info(
        JSON.stringify({
          level: 'info',
          event: 'http_request',
          requestId,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          durationMs: Math.round(durationMs * 10) / 10,
        }),
      );
    });
    next();
  });

  if (process.env.NODE_ENV === 'production' && !process.env.REDIS_URL?.trim()) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'shared_rate_limit_unconfigured',
        message:
          'REDIS_URL is not set. Rate limits stay in this process, so run one API instance or set REDIS_URL before adding replicas.',
      }),
    );
  }
  // These routes are registered before the general /api limiter, so they need their own cap.
  // Signature checks are CPU work, and Vonage or Stripe can also burst legitimate retries.
  const webhookRateLimit = rateLimit({
    scope: 'webhook',
    windowMs: 60_000,
    max: Number(process.env.WEBHOOK_RATE_LIMIT_MAX || 300),
  });
  app.post('/api/webhooks/stripe', webhookRateLimit, express.raw({ type: 'application/json' }), (req, res) => {
    void handleStripeWebhook(req, res);
  });
  app.post(
    '/api/webhooks/vonage/inbound',
    webhookRateLimit,
    express.raw({ type: 'application/json' }),
    handleVonageInboundWebhook,
  );
  app.post(
    '/api/webhooks/vonage/status',
    webhookRateLimit,
    express.raw({ type: 'application/json' }),
    handleVonageStatusWebhook,
  );
  // Throttle before parsing so rejected requests never cost a full JSON parse.
  const signInRateLimit = rateLimit({
    scope: 'auth',
    windowMs: 15 * 60_000,
    max: Number(process.env.AUTH_RATE_LIMIT_MAX || 30),
  });
  // Session renewal runs on every page load and every 15 minutes per open tab, and only works
  // with a valid refresh cookie. It counts toward the general API limit, not the sign-in limit.
  app.use('/api/auth', (req, res, next) =>
    req.path === '/refresh' || req.path === '/logout' ? next() : signInRateLimit(req, res, next),
  );
  app.use('/api', rateLimit({ scope: 'api', windowMs: 60_000, max: Number(process.env.API_RATE_LIMIT_MAX || 240) }));
  app.use(express.json({ limit: '3mb' }));
  app.get('/health', (_, res) => res.json({ status: 'ok' }));
  app.get('/ready', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      return res.json({ status: 'ready' });
    } catch (error) {
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'readiness_failed',
          error: error instanceof Error ? error.message : 'Database unavailable',
        }),
      );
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
    if (err instanceof CorsOriginError)
      return res.status(403).json({ error: 'This origin is not allowed to call the Mahbub API.' });
    // body-parser errors (malformed JSON, payload too large, bad charset) carry a 4xx status.
    if (typeof err?.status === 'number' && err.status >= 400 && err.status < 500 && typeof err?.type === 'string') {
      const message =
        err.type === 'entity.too.large'
          ? 'The request is too large. Use smaller images (under about 1 MB each).'
          : err.type === 'entity.parse.failed'
            ? 'The request body is not valid JSON.'
            : 'The request could not be read.';
      return res.status(err.status).json({ error: message });
    }
    if (isZodError(err)) return res.status(400).json(formatZodError(err));
    if (invalidInputPgCodes.has(err?.code))
      return res.status(400).json({ error: 'Invalid request: one of the identifiers or values is malformed.' });
    if (err instanceof ImageInputError) return res.status(err.status).json({ error: err.message });
    console.error(err);
    if (err?.code === '23505') return res.status(409).json({ error: 'This record already exists' });
    res.status(500).json({ error: 'Internal server error' });
  });
  return app;
}
