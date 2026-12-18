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
import { z } from 'zod';
import type { Config } from './config.js';
import { logger, serializeError } from './logger.js';
import {
  createPayment,
  getPaymentById,
  getPaymentByReference,
  PaymentError,
  processPendingPayment,
  type Payment,
  type PaymentRequest,
} from './payments.js';

const uuid = z.string().uuid();
const paymentId = z.string().regex(/^pay_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const paymentRequestSchema = z.object({
  reference: uuid,
  source_account: z.string().regex(/^[0-9]{10}$/),
  amount: z.string().regex(/^[1-9][0-9]{0,14}$/),
  currency: z.literal('IDR'),
}).strict();
const referenceQuerySchema = z.object({ reference: uuid }).strict();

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

function invalidSignature(res: Response): void {
  res.status(401).json({ error: { code: 'INVALID_SIGNATURE' } });
}

function verifySignature(config: Config): RequestHandler {
  return (req, res, next) => {
    const timestamp = req.get('X-Timestamp');
    const signature = req.get('X-Signature');
    if (!timestamp || !signature || !/^[0-9]{1,12}$/.test(timestamp)) {
      invalidSignature(res);
      return;
    }

    const timestampSeconds = Number(timestamp);
    if (
      !Number.isSafeInteger(timestampSeconds)
      || Math.abs(Date.now() / 1000 - timestampSeconds) > 300
      || !/^v1=[0-9a-f]{64}$/i.test(signature)
    ) {
      invalidSignature(res);
      return;
    }

    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const prefix = Buffer.from(`${timestamp}.${req.method}.${req.originalUrl}.`);
    const expected = createHmac('sha256', config.BANK_API_SECRET)
      .update(prefix)
      .update(rawBody)
      .digest();
    const received = Buffer.from(signature.slice(3), 'hex');
    if (received.length !== expected.length || !timingSafeEqual(expected, received)) {
      invalidSignature(res);
      return;
    }
    next();
  };
}

function parsePaymentRequest(req: Request): PaymentRequest {
  if (!req.is('application/json') || !Buffer.isBuffer(req.body)) {
    throw new RequestError(400, 'VALIDATION', 'Permintaan tidak valid');
  }

  let body: unknown;
  try {
    body = JSON.parse(req.body.toString('utf8'));
  } catch {
    throw new RequestError(400, 'VALIDATION', 'Permintaan tidak valid');
  }
  const parsed = paymentRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new RequestError(400, 'VALIDATION', 'Permintaan tidak valid');
  }
  return parsed.data;
}

function serializeAcceptedPayment(payment: Payment) {
  return {
    payment_id: `pay_${payment.id}`,
    reference: payment.reference,
    status: payment.status,
    created_at: payment.created_at.toISOString(),
  };
}

function serializePayment(payment: Payment) {
  return {
    payment_id: `pay_${payment.id}`,
    reference: payment.reference,
    source_account: payment.source_account,
    amount: payment.amount,
    currency: payment.currency,
    status: payment.status,
    failure_reason: payment.failure_reason,
    updated_at: payment.updated_at.toISOString(),
  };
}

function errorHandler(log: Logger): ErrorRequestHandler {
  return (err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof PaymentError || err instanceof RequestError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message } });
      return;
    }
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: { code: 'VALIDATION', message: 'Permintaan tidak valid' } });
      return;
    }
    const status = (err as { status?: unknown } | null)?.status;
    if (status === 413) {
      res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Permintaan terlalu besar' } });
      return;
    }
    req.log.error({ error: serializeError(err) }, 'unhandled');
    log.error({ error: serializeError(err) }, 'permintaan gagal');
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Kesalahan internal' } });
  };
}

export function createApp(pool: Pool, config: Config, log: Logger = logger) {
  const app = express();
  app.disable('x-powered-by');
  app.use(
    pinoHttp({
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
    }),
  );
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.use('/v1', express.raw({ type: () => true, limit: '16kb' }), verifySignature(config));

  app.post(
    '/v1/payments',
    route(async (req, res) => {
      const input = parsePaymentRequest(req);
      const result = await createPayment(pool, input);
      res.status(result.replayed ? 200 : 202).json(serializeAcceptedPayment(result.payment));
      if (!result.replayed) {
        setImmediate(() => {
          void processPendingPayment(pool, result.payment.id).catch((error: unknown) => {
            log.error(
              { paymentId: result.payment.id, error: serializeError(error) },
              'pemrosesan pembayaran gagal',
            );
          });
        });
      }
    }),
  );

  app.get(
    '/v1/payments',
    route(async (req, res) => {
      const parsed = referenceQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new RequestError(400, 'VALIDATION', 'Permintaan tidak valid');
      }
      const payment = await getPaymentByReference(pool, parsed.data.reference);
      if (!payment) {
        throw new PaymentError(404, 'PAYMENT_NOT_FOUND', 'Pembayaran tidak ditemukan');
      }
      res.json(serializePayment(payment));
    }),
  );

  app.get(
    '/v1/payments/:paymentId',
    route(async (req, res) => {
      const parsed = paymentId.safeParse(req.params.paymentId);
      if (!parsed.success) {
        throw new RequestError(400, 'VALIDATION', 'Permintaan tidak valid');
      }
      const payment = await getPaymentById(pool, parsed.data.slice(4));
      if (!payment) {
        throw new PaymentError(404, 'PAYMENT_NOT_FOUND', 'Pembayaran tidak ditemukan');
      }
      res.json(serializePayment(payment));
    }),
  );

  app.use('/v1', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Endpoint tidak ditemukan' } });
  });
  app.use(errorHandler(log));
  return app;
}
