import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt, { JwtPayload } from 'jsonwebtoken';
import { Request, Response, NextFunction } from 'express';
const accessSecret = () => process.env.JWT_ACCESS_SECRET || 'dev-access-secret';
const refreshSecret = () => process.env.JWT_REFRESH_SECRET || 'dev-refresh-secret';
export function assertAuthSecretsConfigured() {
  if (process.env.NODE_ENV !== 'production') return;

  const access = process.env.JWT_ACCESS_SECRET;
  const refresh = process.env.JWT_REFRESH_SECRET;
  const isConfigured = (value: string | undefined) =>
    Boolean(value && value.length >= 32 && new Set(value).size >= 12 && !/^replace-with-/i.test(value));
  if (!isConfigured(access) || !isConfigured(refresh) || access === refresh) {
    throw new Error(
      'Production requires distinct JWT_ACCESS_SECRET and JWT_REFRESH_SECRET values of at least 32 characters.',
    );
  }
}
export const hashToken = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
export const randomToken = () => crypto.randomBytes(32).toString('hex');
export const hashPassword = (value: string) => bcrypt.hash(value, 12);
export const verifyPassword = (value: string, hash: string) => bcrypt.compare(value, hash);

// Compared when an email is unknown so a failed login takes as long as a wrong password.
const placeholderPasswordHash = '$2a$12$wjU1QzYmSXBIAYgeh4hjwOtma1pAdTY33t0/W25ZVWtfy42QeDotO';
export async function verifyPasswordOrPlaceholder(value: string, hash: string | undefined) {
  const matches = await bcrypt.compare(value, hash || placeholderPasswordHash);
  return Boolean(hash) && matches;
}

const signOptions = { algorithm: 'HS256' } as const;
const verifyOptions: jwt.VerifyOptions = { algorithms: ['HS256'] };

// The random jwtid keeps two tokens issued to one user in the same second distinct,
// so each stored refresh-token hash identifies exactly one session.
export const issueTokens = (userId: string) => ({
  accessToken: jwt.sign({ sub: userId, type: 'access' }, accessSecret(), {
    ...signOptions,
    expiresIn: '15m',
    jwtid: crypto.randomUUID(),
  }),
  refreshToken: jwt.sign({ sub: userId, type: 'refresh' }, refreshSecret(), {
    ...signOptions,
    expiresIn: '30d',
    jwtid: crypto.randomUUID(),
  }),
});

/** Returns the user ID in a signed refresh token. Callers must still check the token against auth_tokens. */
export function verifyRefreshToken(token: string) {
  const payload = jwt.verify(token, refreshSecret(), verifyOptions) as JwtPayload;
  if (payload.type !== 'refresh' || typeof payload.sub !== 'string' || !payload.sub)
    throw new Error('Invalid refresh token');
  return payload.sub;
}

export function auth(req: Request, res: Response, next: NextFunction) {
  const value = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (!value) return res.status(401).json({ error: 'Authentication required' });
  try {
    const payload = jwt.verify(value, accessSecret(), verifyOptions) as JwtPayload;
    if (payload.type !== 'access' || typeof payload.sub !== 'string' || !payload.sub)
      throw new Error('Invalid access token');
    req.userId = payload.sub;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired access token' });
  }
}
// Express augments Request through a namespace. That is the form TypeScript accepts here.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      userId?: string;
    }
  }
}
