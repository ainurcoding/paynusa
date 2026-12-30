import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type { Config } from './config.js';
import {
  decryptTotpSecret,
  encryptTotpSecret,
  hashPassword,
  newTotpSecret,
  verifyPassword,
  verifyTotp,
} from './crypto.js';
import { logger, serializeError } from './logger.js';
import { jwks, signToken, verifyToken } from './tokens.js';

declare global {
  namespace Express {
    interface Request {
      authUserId?: string;
    }
  }
}

const registerBody = z.object({
  email: z.string().email().max(254),
  password: z.string().min(12).max(128),
}).strict();
const loginBody = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(128),
}).strict();
const mfaBody = z.object({ mfaToken: z.string().min(1), code: z.string().regex(/^\d{6}$/) }).strict();
const codeBody = z.object({ code: z.string().regex(/^\d{6}$/) }).strict();
const refreshBody = z.object({ refreshToken: z.string().min(1) }).strict();
const emailIdentifier = (email: string) => createHash('sha256').update(email).digest('hex');
const refreshHash = (token: string) => createHash('sha256').update(token).digest('hex');
const route = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  (req, res, next) => { fn(req, res).catch(next); };

class AuthError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

async function transaction<T>(pool: Pool, action: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function remoteIp(req: Request): string {
  return req.socket.remoteAddress ?? 'unknown';
}

function authenticatedUserId(req: Request): string {
  if (!req.authUserId) throw new AuthError(401, 'INVALID_ACCESS_TOKEN', 'Token akses tidak valid');
  return req.authUserId;
}

function validationMessage(error: z.ZodError): string {
  if (error.issues.some((issue) => issue.path[0] === 'password' && issue.code === 'too_small')) {
    return 'Password terlalu pendek; panjangnya harus 12-128 karakter.';
  }
  if (error.issues.some((issue) => issue.path[0] === 'password' && issue.code === 'too_big')) {
    return 'Password terlalu panjang; panjangnya harus 12-128 karakter.';
  }
  if (error.issues.some((issue) => issue.path[0] === 'email')) {
    return 'Email harus berupa alamat email yang valid dan tidak lebih dari 254 karakter.';
  }
  if (error.issues.some((issue) => issue.code === 'unrecognized_keys')) {
    return 'Permintaan berisi field tambahan yang tidak diperbolehkan.';
  }
  return 'Data permintaan tidak valid. Periksa format dan kelengkapan field.';
}

async function audit(client: PoolClient, userId: string | null, eventType: string, ip: string): Promise<void> {
  await client.query(
    'INSERT INTO auth_events (user_id, event_type, ip) VALUES ($1, $2, $3)',
    [userId, eventType, ip],
  );
}

async function acquireAttemptLock(client: PoolClient, identifier: string, ip: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${identifier}:${ip}`]);
}

async function assertAttemptAllowed(client: PoolClient, identifier: string, ip: string): Promise<void> {
  const result = await client.query<{ retry_at: Date }>(
    `SELECT min(created_at) + interval '15 minutes' AS retry_at
       FROM login_attempts
      WHERE identifier = $1 AND ip = $2 AND succeeded = false
        AND created_at > now() - interval '15 minutes'`,
    [identifier, ip],
  );
  const failures = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM login_attempts
      WHERE identifier = $1 AND ip = $2 AND succeeded = false
        AND created_at > now() - interval '15 minutes'`,
    [identifier, ip],
  );
  if (Number(failures.rows[0]?.count ?? 0) >= 5) {
    const retryAt = result.rows[0]?.retry_at;
    const retryAfter = retryAt ? Math.max(1, Math.ceil((retryAt.getTime() - Date.now()) / 1000)) : 900;
    throw new AuthError(429, 'TOO_MANY_ATTEMPTS', String(retryAfter));
  }
}

async function recordAttempt(
  client: PoolClient,
  identifier: string,
  ip: string,
  succeeded: boolean,
): Promise<void> {
  await client.query(
    'INSERT INTO login_attempts (identifier, ip, succeeded) VALUES ($1, $2, $3)',
    [identifier, ip, succeeded],
  );
}

async function issueSession(
  client: PoolClient,
  config: Config,
  userId: string,
  familyId: string = randomUUID(),
): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
  const accessToken = await signToken(config, userId, 'access', 900);
  const refreshToken = randomBytes(32).toString('base64url');
  await client.query(
    `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + interval '7 days')`,
    [userId, familyId, refreshHash(refreshToken)],
  );
  return { accessToken, refreshToken, expiresIn: 900 };
}

function setRetryAfter(res: Response, error: AuthError): void {
  const seconds = Number(error.message);
  if (Number.isSafeInteger(seconds) && seconds > 0) res.setHeader('Retry-After', String(seconds));
}

export function createApp(pool: Pool, config: Config, log: Logger = logger) {
  const app = express();
  app.disable('x-powered-by');
  app.use(pinoHttp({
    logger: log,
    genReqId: () => randomUUID(),
    autoLogging: { ignore: (req) => req.url === '/health' },
    customLogLevel: (_req, res, err) =>
      err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
    serializers: {
      req: (req) => ({ id: req.id, method: req.method, url: req.url?.split('?')[0] }),
      res: (res) => ({ statusCode: res.statusCode }),
      err: serializeError,
    },
  }));
  app.use(express.json({ limit: '16kb' }));

  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.get('/ready', route(async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ status: 'ready' });
  }));
  app.get('/.well-known/jwks.json', route(async (_req, res) => {
    res.json(await jwks(config));
  }));

  app.post('/v1/auth/register', route(async (req, res) => {
    const body = registerBody.parse(req.body);
    const email = body.email.trim().toLowerCase();
    const passwordHash = await hashPassword(body.password);
    const ip = remoteIp(req);
    const result = await transaction(pool, async (client) => {
      const inserted = await client.query<{ id: string; email: string }>(
        `INSERT INTO users (email, password_hash) VALUES ($1, $2)
         ON CONFLICT (email) DO NOTHING RETURNING id, email`,
        [email, passwordHash],
      );
      if (!inserted.rowCount) throw new AuthError(409, 'EMAIL_TAKEN', 'Email sudah terdaftar');
      await audit(client, inserted.rows[0]!.id, 'REGISTER', ip);
      return inserted.rows[0]!;
    });
    res.status(201).json(result);
  }));

  app.post('/v1/auth/login', route(async (req, res) => {
    const body = loginBody.parse(req.body);
    const email = body.email.trim().toLowerCase();
    const identifier = emailIdentifier(email);
    const ip = remoteIp(req);
    const outcome = await transaction(pool, async (client) => {
      await acquireAttemptLock(client, identifier, ip);
      await assertAttemptAllowed(client, identifier, ip);
      const found = await client.query<{
        id: string; password_hash: string; mfa_enabled: boolean;
      }>('SELECT id, password_hash, mfa_enabled FROM users WHERE email = $1', [email]);
      const user = found.rows[0];
      const passwordValid = await verifyPassword(body.password, user?.password_hash);
      if (!user || !passwordValid) {
        await recordAttempt(client, identifier, ip, false);
        await audit(client, user?.id ?? null, 'LOGIN_FAIL', ip);
        return { invalid: true as const };
      }
      await recordAttempt(client, identifier, ip, true);
      if (user.mfa_enabled) {
        const mfaToken = await signToken(config, user.id, 'mfa', 300, { identifier });
        return { mfaRequired: true as const, mfaToken };
      }
      await audit(client, user.id, 'LOGIN_OK', ip);
      return { session: await issueSession(client, config, user.id) };
    });
    if ('invalid' in outcome) throw new AuthError(401, 'INVALID_CREDENTIALS', 'Email atau password salah');
    res.json('mfaRequired' in outcome ? outcome : outcome.session);
  }));

  app.post('/v1/auth/login/mfa', route(async (req, res) => {
    const body = mfaBody.parse(req.body);
    const ip = remoteIp(req);
    let payload;
    try {
      payload = await verifyToken(config, body.mfaToken);
      if (payload.token_use !== 'mfa' || typeof payload.sub !== 'string' || typeof payload.identifier !== 'string') {
        throw new Error('Token MFA tidak valid');
      }
    } catch {
      const identifier = emailIdentifier(body.mfaToken);
      await transaction(pool, async (client) => {
        await acquireAttemptLock(client, identifier, ip);
        await assertAttemptAllowed(client, identifier, ip);
        await recordAttempt(client, identifier, ip, false);
        await audit(client, null, 'MFA_FAIL', ip);
      });
      throw new AuthError(401, 'INVALID_MFA', 'Autentikasi MFA tidak valid');
    }
    const identifier = payload.identifier;
    const result = await transaction(pool, async (client) => {
      await acquireAttemptLock(client, identifier, ip);
      await assertAttemptAllowed(client, identifier, ip);
      const user = await client.query<{
        mfa_secret_enc: string | null; mfa_last_step: string | null;
      }>('SELECT mfa_secret_enc, mfa_last_step FROM users WHERE id = $1 AND mfa_enabled = true FOR UPDATE', [payload.sub]);
      const encrypted = user.rows[0]?.mfa_secret_enc;
      const step = encrypted ? verifyTotp(decryptTotpSecret(encrypted, config), body.code) : undefined;
      const lastStep = user.rows[0]?.mfa_last_step === null ? undefined : Number(user.rows[0]?.mfa_last_step);
      if (step === undefined || lastStep !== undefined && step <= lastStep) {
        await recordAttempt(client, identifier, ip, false);
        await audit(client, user.rows[0] ? payload.sub! : null, 'MFA_FAIL', ip);
        return { invalid: true as const };
      }
      await client.query('UPDATE users SET mfa_last_step = $2 WHERE id = $1', [payload.sub, step]);
      await recordAttempt(client, identifier, ip, true);
      await audit(client, payload.sub!, 'LOGIN_OK', ip);
      return { session: await issueSession(client, config, payload.sub!) };
    });
    if ('invalid' in result) throw new AuthError(401, 'INVALID_MFA', 'Autentikasi MFA tidak valid');
    res.json(result.session);
  }));

  const authenticate: RequestHandler = (req, _res, next) => {
    const authorization = z.string()
      .regex(/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
      .safeParse(req.header('authorization') ?? '');
    if (!authorization.success) {
      next(new AuthError(401, 'INVALID_ACCESS_TOKEN', 'Token akses tidak valid'));
      return;
    }
    void verifyToken(config, authorization.data.slice(7))
      .then((payload) => {
        if (payload.token_use !== 'access' || typeof payload.sub !== 'string') {
          next(new AuthError(401, 'INVALID_ACCESS_TOKEN', 'Token akses tidak valid'));
          return;
        }
        req.authUserId = payload.sub;
        next();
      })
      .catch(() => {
        next(new AuthError(401, 'INVALID_ACCESS_TOKEN', 'Token akses tidak valid'));
      });
  };

  app.post('/v1/auth/mfa/enroll', authenticate, route(async (req, res) => {
    const userId = authenticatedUserId(req);
    const user = await pool.query<{ email: string; mfa_secret_enc: string | null }>(
      'SELECT email, mfa_secret_enc FROM users WHERE id = $1',
      [userId],
    );
    if (!user.rowCount) throw new AuthError(401, 'INVALID_ACCESS_TOKEN', 'Token akses tidak valid');
    if (user.rows[0]!.mfa_secret_enc) {
      throw new AuthError(409, 'MFA_ALREADY_ENROLLED', 'MFA sudah didaftarkan');
    }
    const secret = newTotpSecret();
    const encrypted = encryptTotpSecret(secret, config);
    const updated = await pool.query(
      `UPDATE users
          SET mfa_secret_enc = $2, mfa_enabled = false, mfa_last_step = NULL
        WHERE id = $1 AND mfa_secret_enc IS NULL
        RETURNING id`,
      [userId, encrypted],
    );
    if (!updated.rowCount) throw new AuthError(409, 'MFA_ALREADY_ENROLLED', 'MFA sudah didaftarkan');
    const issuer = 'PayNusa';
    const label = encodeURIComponent(`${issuer}:${user.rows[0]!.email}`);
    const otpauthUri = `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
    res.json({ secret, otpauthUri });
  }));

  app.post('/v1/auth/mfa/verify-enrollment', authenticate, route(async (req, res) => {
    const body = codeBody.parse(req.body);
    const userId = authenticatedUserId(req);
    const ip = remoteIp(req);
    const verified = await transaction(pool, async (client) => {
      const user = await client.query<{ email: string; mfa_secret_enc: string | null }>(
        'SELECT email, mfa_secret_enc FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      const identifier = user.rows[0] ? emailIdentifier(user.rows[0].email) : userId;
      await acquireAttemptLock(client, identifier, ip);
      await assertAttemptAllowed(client, identifier, ip);
      const encrypted = user.rows[0]?.mfa_secret_enc;
      const step = encrypted ? verifyTotp(decryptTotpSecret(encrypted, config), body.code) : undefined;
      if (step === undefined) {
        await recordAttempt(client, identifier, ip, false);
        await audit(client, user.rows[0] ? userId : null, 'MFA_FAIL', ip);
        return false;
      }
      await client.query(
        'UPDATE users SET mfa_enabled = true, mfa_last_step = $2 WHERE id = $1',
        [userId, step],
      );
      await recordAttempt(client, identifier, ip, true);
      await audit(client, userId, 'MFA_ENABLED', ip);
      return true;
    });
    if (!verified) throw new AuthError(401, 'INVALID_MFA', 'Autentikasi MFA tidak valid');
    res.status(204).end();
  }));

  app.post('/v1/auth/refresh', route(async (req, res) => {
    const body = refreshBody.parse(req.body);
    const tokenHash = refreshHash(body.refreshToken);
    const result = await transaction(pool, async (client) => {
      const selected = await client.query<{
        id: string; user_id: string; family_id: string; expires_at: Date; revoked_at: Date | null;
      }>('SELECT id, user_id, family_id, expires_at, revoked_at FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE', [tokenHash]);
      const row = selected.rows[0];
      if (!row) return { invalid: true as const };
      if (row.revoked_at) {
        await client.query('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE family_id = $1', [row.family_id]);
        await audit(client, row.user_id, 'REFRESH_REUSE_DETECTED', remoteIp(req));
        return { invalid: true as const };
      }
      if (row.expires_at.getTime() <= Date.now()) return { invalid: true as const };
      await client.query('UPDATE refresh_tokens SET revoked_at = now() WHERE id = $1', [row.id]);
      return { session: await issueSession(client, config, row.user_id, row.family_id) };
    });
    if ('invalid' in result) throw new AuthError(401, 'INVALID_REFRESH_TOKEN', 'Refresh token tidak valid');
    res.json(result.session);
  }));

  app.post('/v1/auth/logout', route(async (req, res) => {
    const body = refreshBody.parse(req.body);
    await transaction(pool, async (client) => {
      const selected = await client.query<{ family_id: string; user_id: string }>(
        'SELECT family_id, user_id FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE',
        [refreshHash(body.refreshToken)],
      );
      const row = selected.rows[0];
      if (!row) return;
      await client.query('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, now()) WHERE family_id = $1', [row.family_id]);
      await audit(client, row.user_id, 'LOGOUT', remoteIp(req));
    });
    res.status(204).end();
  }));

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) {
      res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: validationMessage(err),
        },
      });
      return;
    }
    if (err instanceof AuthError) {
      if (err.status === 429) setRetryAfter(res, err);
      res.status(err.status).json({ error: { code: err.code, message: err.status === 429 ? 'Terlalu banyak percobaan' : err.message } });
      return;
    }
    const status = (err as { status?: number; statusCode?: number } | null)?.status ??
      (err as { statusCode?: number } | null)?.statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ error: { code: 'BAD_REQUEST', message: 'Permintaan tidak valid' } });
      return;
    }
    req.log?.error({ error: serializeError(err) }, 'unhandled');
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Terjadi kesalahan internal' } });
  });
  return app;
}
