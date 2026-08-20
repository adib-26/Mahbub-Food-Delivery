import path from 'node:path';
import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { expireStalePendingOrders, router } from './routes';

dotenv.config();
dotenv.config({ path: path.resolve(process.cwd(), '../../.env'), override: false });

const app = express();
app.use(helmet());
app.use(cors({ origin: process.env.APP_URL || 'http://localhost:5173' }));
app.use(express.json({ limit: '3mb' }));
app.get('/health', (_, res) => res.json({ status: 'ok' }));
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
app.listen(port, () => console.log(`API listening on ${port}`));
