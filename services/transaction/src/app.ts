import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import express, {
  type ErrorRequestHandler,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import type { Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import type { Pool } from 'pg';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { JWTPayload, JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import { BankClient, createBankClient, type BankPayment } from './bank-client.js';
import type { Config } from './config.js';
import { logger, serializeError } from './logger.js';
import {
  createTopup,
  finalizeTopup,
  findTopupByIdempotency,
  getTopup,
  getTopupByReference,
  hasWebhookEvent,
  recordWebhookEvent,
  setBankPaymentId,
  TopupError,
  type Topup,
} from './topups.js';
import {
  createWalletClient,
  WalletClientError,
  type WalletAccount,
  type WalletClient,
} from './wallet-client.js';

const topupBodySchema = z.object({
  amount: z.number().int().safe().positive(),
  sourceAccountNumber: z.string().regex(/^[0-9]{10}$/),
}).strict();
const topupIdSchema = z.string().uuid();
const webhookSchema = z.object({
  event_id: z.string().min(1).max(128),
  event_type: z.enum(['payment.succeeded', 'payment.failed']),
  payment_id: z.string().regex(/^pay_[0-9a-f-]{36}$/i),
  reference: z.string().uuid(),
  amount: z.string().regex(/^[1-9][0-9]{0,14}$/),
  currency: z.literal('IDR'),
  status: z.enum(['SUCCEEDED', 'FAILED']),
  failure_reason: z.string().nullable(),
  occurred_at: z.string().datetime({ offset: true }),
}).strict();

interface BankApi {
  createPayment(input: {
    reference: string;
    source_account: string;
    amount: string;
    currency: 'IDR';
  }): Promise<{ paymentId: string }>;
  getPayment(paymentId: string): Promise<BankPayment>;
}

interface WalletApi {
  listAccounts(ownerRef: string, type: WalletAccount['type']): Promise<WalletAccount[]>;
  postJournal(input: Parameters<WalletClient['postJournal']>[0]): Promise<void>;
}

export interface TransactionDependencies {
  bank: BankApi;
  wallet: WalletApi;
}

class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RequestError';
  }
}

const route =
  (handler: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  (req, res, next) => {
    handler(req, res).catch(next);
  };

type AccessTokenKeyResolver = JWTVerifyGetKey;

declare global {
  namespace Express {
    interface Request {
      authenticatedUserId?: string;
    }
  }
}

function accessTokenMiddleware(config: Config, resolveKey: AccessTokenKeyResolver): RequestHandler {
  return (req, _res, next) => {
    const authorization = req.get('Authorization') ?? '';
    const match = /^Bearer ([^\s]+)$/.exec(authorization);
    if (!match) {
      next(new RequestError(401, 'UNAUTHENTICATED', 'Autentikasi diperlukan'));
      return;
    }

    void jwtVerify(match[1]!, resolveKey, {
      algorithms: ['EdDSA'],
      issuer: config.JWT_ISSUER,
      audience: config.JWT_AUDIENCE,
      requiredClaims: ['exp', 'sub', 'token_use'],
    })
      .then(({ payload }: { payload: JWTPayload }) => {
        const subject = z.string().min(1).max(128)
          .refine((value) => value.trim().length > 0)
          .safeParse(payload.sub);
        if (!subject.success || payload.token_use !== 'access') {
          next(new RequestError(401, 'UNAUTHENTICATED', 'Autentikasi diperlukan'));
          return;
        }
        req.authenticatedUserId = subject.data;
        next();
      })
      .catch(() => {
        next(new RequestError(401, 'UNAUTHENTICATED', 'Autentikasi diperlukan'));
      });
  };
}

function userIdFrom(req: Request): string {
  if (!req.authenticatedUserId) {
    throw new RequestError(401, 'UNAUTHENTICATED', 'Autentikasi diperlukan');
  }
  return req.authenticatedUserId;
}

function serializeAcceptedTopup(topup: Topup) {
  return {
    id: topup.id,
    status: topup.status,
    amount: Number(topup.amount),
    sourceAccountNumber: topup.source_account_number,
    createdAt: topup.created_at.toISOString(),
  };
}

function serializeTopup(topup: Topup) {
  return {
    id: topup.id,
    status: topup.status,
    amount: Number(topup.amount),
    sourceAccountNumber: topup.source_account_number,
    bankPaymentId: topup.bank_payment_id,
    failureReason: topup.failure_reason,
    createdAt: topup.created_at.toISOString(),
    updatedAt: topup.updated_at.toISOString(),
  };
}

function errorHandler(log: Logger): ErrorRequestHandler {
  return (error: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    if (error instanceof RequestError || error instanceof TopupError) {
      res.status(error.status).json({ error: { code: error.code, message: error.message } });
      return;
    }
    if (error instanceof WalletClientError) {
      if (error.status === 404) {
        res.status(422).json({
          error: { code: 'WALLET_NOT_FOUND', message: 'Akun dompet pengguna tidak ditemukan' },
        });
        return;
      }
      res.status(503).json({
        error: { code: 'WALLET_UNAVAILABLE', message: 'Wallet Service tidak tersedia' },
      });
      return;
    }
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Permintaan tidak valid' } });
      return;
    }
    const status = (error as { status?: unknown } | null)?.status;
    if (status === 400) {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Permintaan tidak valid' } });
      return;
    }
    if (status === 413) {
      res.status(413).json({ error: { code: 'VALIDATION_ERROR', message: 'Permintaan terlalu besar' } });
      return;
    }
    req.log.error({ error: serializeError(error) }, 'unhandled');
    log.error({ error: serializeError(error) }, 'permintaan gagal');
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Kesalahan internal' } });
  };
}

function validWebhookSignature(req: Request, config: Config): boolean {
  const timestamp = req.get('X-Timestamp');
  const receivedSignature = req.get('X-Signature');
  if (
    !timestamp
    || !/^[0-9]{1,12}$/.test(timestamp)
    || !receivedSignature
    || !/^v1=[0-9a-f]{64}$/i.test(receivedSignature)
    || !Buffer.isBuffer(req.body)
    || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300
  ) {
    return false;
  }
  const expected = Buffer.from(
    createHmac('sha256', config.WEBHOOK_SECRET)
      .update(`${timestamp}.${req.method}.${req.originalUrl}.`)
      .update(req.body)
      .digest('hex'),
    'hex',
  );
  const received = Buffer.from(receivedSignature.slice(3), 'hex');
  return expected.length === received.length && timingSafeEqual(expected, received);
}

async function handleWebhook(
  pool: Pool,
  config: Config,
  dependencies: TransactionDependencies,
  req: Request,
  res: Response,
): Promise<void> {
  if (!validWebhookSignature(req, config)) {
    res.status(401).json({ error: { code: 'INVALID_SIGNATURE' } });
    return;
  }
  if (!req.is('application/json') || !Buffer.isBuffer(req.body)) {
    throw new RequestError(400, 'VALIDATION_ERROR', 'Permintaan tidak valid');
  }

  let rawPayload: unknown;
  try {
    rawPayload = JSON.parse(req.body.toString('utf8'));
  } catch {
    throw new RequestError(400, 'VALIDATION_ERROR', 'Permintaan tidak valid');
  }
  const event = webhookSchema.safeParse(rawPayload);
  if (!event.success) {
    throw new RequestError(400, 'VALIDATION_ERROR', 'Permintaan tidak valid');
  }
  const payload = event.data;
  if (
    (payload.status === 'SUCCEEDED' && payload.event_type !== 'payment.succeeded')
    || (payload.status === 'FAILED' && payload.event_type !== 'payment.failed')
  ) {
    throw new RequestError(400, 'VALIDATION_ERROR', 'Permintaan tidak valid');
  }
  if (await hasWebhookEvent(pool, payload.event_id)) {
    res.status(200).json({ status: 'ok' });
    return;
  }

  const topup = await getTopupByReference(pool, payload.reference);
  if (!topup) {
    await recordWebhookEvent(pool, payload.event_id, null);
    res.status(404).json({ error: { code: 'TOPUP_NOT_FOUND', message: 'Top-up tidak ditemukan' } });
    return;
  }
  if (payload.amount !== topup.amount || payload.currency !== 'IDR') {
    await recordWebhookEvent(pool, payload.event_id, topup.id);
    throw new RequestError(400, 'WEBHOOK_MISMATCH', 'Data webhook tidak sesuai');
  }
  if (topup.status !== 'PENDING') {
    await recordWebhookEvent(pool, payload.event_id, topup.id);
    res.status(200).json({ status: 'ok' });
    return;
  }

  let bankPayment: BankPayment;
  try {
    bankPayment = await dependencies.bank.getPayment(payload.payment_id);
  } catch {
    res.status(503).json({ error: { code: 'BANK_UNAVAILABLE', message: 'Bank Simulator tidak tersedia' } });
    return;
  }
  if (
    bankPayment.reference !== topup.id
    || bankPayment.amount !== topup.amount
    || bankPayment.status !== payload.status
  ) {
    await recordWebhookEvent(pool, payload.event_id, topup.id);
    throw new RequestError(409, 'BANK_STATUS_MISMATCH', 'Status bank tidak sesuai');
  }

  if (payload.status === 'SUCCEEDED') {
    try {
      const [walletAccounts, clearingAccounts] = await Promise.all([
        dependencies.wallet.listAccounts(topup.user_id, 'WALLET_USER'),
        dependencies.wallet.listAccounts('bank-nusantara', 'TOPUP_CLEARING'),
      ]);
      const walletAccount = walletAccounts.find((account) => account.status === 'ACTIVE');
      const clearingAccount = clearingAccounts.find((account) => account.status === 'ACTIVE');
      if (!walletAccount || !clearingAccount) {
        res.status(503).json({ error: { code: 'WALLET_UNAVAILABLE', message: 'Akun ledger tidak tersedia' } });
        return;
      }
      await dependencies.wallet.postJournal({
        idempotencyKey: `topup:${topup.id}`,
        transactionRef: topup.id,
        kind: 'TOPUP',
        lines: [
          { accountId: clearingAccount.id, direction: 'DEBIT', amount: topup.amount },
          { accountId: walletAccount.id, direction: 'CREDIT', amount: topup.amount },
        ],
      });
    } catch (error) {
      if (error instanceof WalletClientError && error.status === 404) {
        res.status(503).json({
          error: { code: 'WALLET_UNAVAILABLE', message: 'Akun ledger tidak tersedia' },
        });
        return;
      }
      res.status(503).json({ error: { code: 'WALLET_UNAVAILABLE', message: 'Wallet Service tidak tersedia' } });
      return;
    }
  }

  const status = payload.status === 'SUCCEEDED'
    ? 'SUCCEEDED'
    : payload.failure_reason === 'EXPIRED'
      ? 'EXPIRED'
      : 'FAILED';
  await finalizeTopup(
    pool,
    topup.id,
    status,
    status === 'SUCCEEDED' ? null : payload.failure_reason ?? 'BANK_FAILED',
    payload.event_id,
  );
  res.status(200).json({ status: 'ok' });
}

export function createApp(
  pool: Pool,
  config: Config,
  log: Logger = logger,
  dependencies: TransactionDependencies = {
    bank: createBankClient(config),
    wallet: createWalletClient(config),
  },
  resolveAuthKey: AccessTokenKeyResolver = createRemoteJWKSet(new URL(config.AUTH_JWKS_URL)),
) {
  const app = express();
  app.disable('x-powered-by');
  app.use(
    pinoHttp({
      logger: log,
      genReqId: () => randomUUID(),
      autoLogging: { ignore: (req) => req.url === '/health' },
      customLogLevel: (_req, res, error) =>
        error || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
      serializers: {
        req: (req) => ({ id: req.id, method: req.method, url: req.url?.split('?')[0] }),
        res: (res) => ({ statusCode: res.statusCode }),
        err: serializeError,
      },
    }),
  );
  app.disable('etag');

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.get(
    '/ready',
    route(async (_req, res) => {
      await pool.query('SELECT 1');
      res.json({ status: 'ready' });
    }),
  );

  app.post(
    '/webhooks/bank',
    express.raw({ type: 'application/json', limit: '16kb' }),
    route((req, res) => handleWebhook(pool, config, dependencies, req, res)),
  );

  app.post(
    '/v1/topups',
    accessTokenMiddleware(config, resolveAuthKey),
    express.json({ limit: '16kb' }),
    route(async (req, res) => {
      const userId = userIdFrom(req);
      const idempotencyKey = req.get('Idempotency-Key');
      if (!idempotencyKey || !/^[\s\S]{8,64}$/.test(idempotencyKey)) {
        throw new RequestError(400, 'VALIDATION_ERROR', 'Idempotency-Key tidak valid');
      }
      if (!req.is('application/json')) {
        throw new RequestError(400, 'VALIDATION_ERROR', 'Content-Type harus application/json');
      }
      const parsed = topupBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new RequestError(400, 'VALIDATION_ERROR', 'Permintaan tidak valid');
      }
      const replayed = await findTopupByIdempotency(
        pool,
        userId,
        idempotencyKey,
        parsed.data,
      );
      if (replayed) {
        res.status(200).json(serializeAcceptedTopup(replayed.topup));
        return;
      }

      if (parsed.data.amount > 5_000_000) {
        throw new RequestError(422, 'AMOUNT_LIMIT_EXCEEDED', 'Batas nominal top-up terlampaui');
      }

      const walletAccounts = await dependencies.wallet.listAccounts(userId, 'WALLET_USER');
      if (!walletAccounts.some((account) => account.status === 'ACTIVE')) {
        throw new RequestError(422, 'WALLET_NOT_FOUND', 'Akun dompet pengguna tidak ditemukan');
      }

      const created = await createTopup(pool, {
        userId,
        idempotencyKey,
        amount: parsed.data.amount,
        sourceAccountNumber: parsed.data.sourceAccountNumber,
      });
      if (created.replayed) {
        res.status(200).json(serializeAcceptedTopup(created.topup));
        return;
      }

      try {
        const bankPayment = await dependencies.bank.createPayment({
          reference: created.topup.id,
          source_account: created.topup.source_account_number,
          amount: created.topup.amount,
          currency: 'IDR',
        });
        await setBankPaymentId(pool, created.topup.id, bankPayment.paymentId);
      } catch (error) {
        const safeError = serializeError(error);
        log.warn(
          { topupId: created.topup.id, error: safeError },
          'pemanggilan bank gagal; top-up dipertahankan PENDING',
        );
      }
      res.status(202).json(serializeAcceptedTopup(created.topup));
    }),
  );

  app.get(
    '/v1/topups/:id',
    accessTokenMiddleware(config, resolveAuthKey),
    route(async (req, res) => {
      const userId = userIdFrom(req);
      const parsedId = topupIdSchema.safeParse(req.params.id);
      if (!parsedId.success) {
        throw new RequestError(400, 'VALIDATION_ERROR', 'ID top-up tidak valid');
      }
      const topup = await getTopup(pool, parsedId.data, userId);
      if (!topup) {
        throw new RequestError(404, 'TOPUP_NOT_FOUND', 'Top-up tidak ditemukan');
      }
      res.json(serializeTopup(topup));
    }),
  );

  app.use(errorHandler(log));
  return app;
}
