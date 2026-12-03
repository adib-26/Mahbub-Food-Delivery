import path from 'node:path';
import dotenv from 'dotenv';
import { assertAuthSecretsConfigured } from './auth';
import { createApp } from './app';
import { pool } from './db';
import { expireStalePendingOrders, retryPendingStripeRefunds } from './routes';
import { checkStorage } from './storage';
import { isStripeConfigured, isStripeWebhookConfigured } from './stripe';
import { deleteStaleAuthTokens, sweepAbandonedUploads } from './maintenance';
import { isVonageWebhookConfigured, isWhatsAppConfigured } from './whatsapp';

dotenv.config();
dotenv.config({ path: path.resolve(process.cwd(), '../../.env'), override: false });
assertAuthSecretsConfigured();
if (isStripeConfigured() && !isStripeWebhookConfigured()) {
  // Without the webhook, a payment is only recorded if the customer's browser returns to
  // the success page. Closing the tab early leaves a paid order unconfirmed.
  console.warn(
    JSON.stringify({
      level: 'warn',
      event: 'stripe_webhook_not_configured',
      message:
        'STRIPE_SECRET_KEY is set but STRIPE_WEBHOOK_SECRET is not. Configure the webhook so payments are confirmed even if the customer closes the tab.',
    }),
  );
}
if (isWhatsAppConfigured() && !isVonageWebhookConfigured()) {
  console.warn(
    JSON.stringify({
      level: 'warn',
      event: 'vonage_webhook_not_configured',
      message:
        'VONAGE_API_KEY is set but VONAGE_SIGNATURE_SECRET is not. Inbound and status callbacks will be rejected until the signature secret is set.',
    }),
  );
}

const app = createApp();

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
  try {
    const removedTokens = await deleteStaleAuthTokens(pool);
    const uploadRoot = path.resolve(process.cwd(), process.env.STORAGE_LOCAL_DIR?.trim() || 'uploads');
    const removedFiles =
      (process.env.STORAGE_DRIVER || 'local').trim().toLowerCase() === 'local'
        ? await sweepAbandonedUploads(uploadRoot)
        : 0;
    if (removedTokens || removedFiles) {
      console.info(JSON.stringify({ level: 'info', event: 'cleanup_completed', removedTokens, removedFiles }));
    }
  } catch (error) {
    console.error('Unable to clean unused auth tokens or abandoned uploads', error);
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
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'storage_unavailable',
        error: error instanceof Error ? error.message : 'Unknown error',
      }),
    );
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
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'shutdown_failed',
          error: error instanceof Error ? error.message : 'Unknown error',
        }),
      );
      process.exit(1);
    }
  };
  if (server) server.close(() => void closeDatabase());
  else void closeDatabase();
  setTimeout(() => process.exit(1), Number(process.env.SHUTDOWN_TIMEOUT_MS || 15_000)).unref();
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
