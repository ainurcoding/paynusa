import type { Logger } from 'pino';
import type { Pool } from 'pg';
import type { Config } from './config.js';
import { logger as defaultLogger, serializeError } from './logger.js';
import {
  expirePendingPayment,
  listPendingPayments,
  processPendingPayment,
  type DeliveryScenario,
  type Payment,
  type PaymentProcessingOptions,
} from './payments.js';
import { signRequest } from './signature.js';

const PAYMENT_EXPIRY_MS = 24 * 60 * 60 * 1000;
const WEBHOOK_TIMEOUT_MS = 10_000;
export const WEBHOOK_RETRY_DELAYS_MS = [
  60_000,
  5 * 60_000,
  30 * 60_000,
  2 * 60 * 60_000,
  12 * 60 * 60_000,
] as const;

export interface TimerScheduler {
  now(): Date;
  schedule(callback: () => void | Promise<void>, delayMs: number): () => void;
}

export type WebhookFetcher = (
  url: string,
  init: RequestInit,
) => Promise<Pick<Response, 'status'>>;

export const systemScheduler: TimerScheduler = {
  now: () => new Date(),
  schedule: (callback, delayMs) => {
    const timer = setTimeout(() => {
      void callback();
    }, delayMs);
    return () => clearTimeout(timer);
  },
};

interface ScenarioBehavior extends PaymentProcessingOptions {
  delayRequestResponse: boolean;
}

interface DeliveryRow {
  id: string;
  event_id: string;
  payload: unknown;
  status: 'PENDING' | 'DELIVERED' | 'FAILED';
  attempt_count: number;
  scenario_code: DeliveryScenario;
  duplicate_sent: boolean;
  next_attempt_at: Date;
}

interface ClaimedDelivery extends DeliveryRow {
  attempt_count: number;
}

function getScenario(payment: Payment, enabled: boolean): ScenarioBehavior {
  if (!enabled) return { deliveryScenario: 'NORMAL', delayRequestResponse: false };

  switch (payment.source_account.slice(-4)) {
    case '0002':
      return {
        failureReason: 'INSUFFICIENT_FUNDS',
        deliveryScenario: 'NORMAL',
        delayRequestResponse: false,
      };
    case '0003':
      return {
        failureReason: 'ACCOUNT_BLOCKED',
        deliveryScenario: 'NORMAL',
        delayRequestResponse: false,
      };
    case '0004':
      return { deliveryScenario: 'DUPLICATE', delayRequestResponse: false };
    case '0005':
      return { deliveryScenario: 'DELAYED', delayRequestResponse: false };
    case '0006':
      return { deliveryScenario: 'INVALID_SIGNATURE', delayRequestResponse: false };
    case '0007':
      return {
        deliveryScenario: 'AMOUNT_MISMATCH',
        webhookAmount: (BigInt(payment.amount) + 1n).toString(),
        delayRequestResponse: false,
      };
    case '0008':
      return { deliveryScenario: 'REPLAY', delayRequestResponse: false };
    case '0009':
      return { deliveryScenario: 'NORMAL', delayRequestResponse: true };
    default:
      return { deliveryScenario: 'NORMAL', delayRequestResponse: false };
  }
}

async function claimDelivery(
  pool: Pool,
  id: string,
  duplicate: boolean,
): Promise<ClaimedDelivery | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<DeliveryRow>(
      `SELECT id::text, event_id, payload, status, attempt_count, scenario_code,
              duplicate_sent, next_attempt_at
         FROM webhook_deliveries
        WHERE id = $1
        FOR UPDATE`,
      [id],
    );
    const row = result.rows[0];
    if (
      !row
      || (duplicate
        ? row.status !== 'DELIVERED' || row.scenario_code !== 'DUPLICATE' || row.duplicate_sent
        : row.status !== 'PENDING')
    ) {
      await client.query('COMMIT');
      return null;
    }

    await client.query(
      `UPDATE webhook_deliveries
          SET attempt_count = attempt_count + 1,
              duplicate_sent = CASE WHEN $2 THEN true ELSE duplicate_sent END
        WHERE id = $1`,
      [id, duplicate],
    );
    await client.query('COMMIT');
    return { ...row, attempt_count: row.attempt_count + 1, duplicate_sent: row.duplicate_sent || duplicate };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function recordDeliveryResult(
  pool: Pool,
  delivery: ClaimedDelivery,
  succeeded: boolean,
  duplicate: boolean,
  now: Date,
): Promise<number | null> {
  if (duplicate) return null;
  if (succeeded) {
    await pool.query(
      `UPDATE webhook_deliveries
          SET status = 'DELIVERED', delivered_at = $2, next_attempt_at = $2
        WHERE id = $1 AND status = 'PENDING'`,
      [delivery.id, now],
    );
    return null;
  }

  const retryDelay = WEBHOOK_RETRY_DELAYS_MS[delivery.attempt_count - 1];
  if (retryDelay !== undefined) {
    const nextAttemptAt = new Date(now.getTime() + retryDelay);
    await pool.query(
      `UPDATE webhook_deliveries
          SET next_attempt_at = $2
        WHERE id = $1 AND status = 'PENDING'`,
      [delivery.id, nextAttemptAt],
    );
    return retryDelay;
  }

  await pool.query(
    `UPDATE webhook_deliveries
        SET status = 'FAILED', next_attempt_at = $2
      WHERE id = $1 AND status = 'PENDING'`,
    [delivery.id, now],
  );
  return null;
}

export class PaymentRuntime {
  private readonly scheduled = new Map<string, () => void>();

  constructor(
    private readonly pool: Pool,
    private readonly config: Config,
    private readonly scheduler: TimerScheduler = systemScheduler,
    private readonly fetcher: WebhookFetcher = fetch,
    private readonly log: Logger = defaultLogger,
  ) {}

  shouldDelayRequestResponse(sourceAccount: string): boolean {
    return this.config.SIMULATOR_SCENARIOS && sourceAccount.endsWith('0009');
  }

  delayScenarioResponse(): Promise<void> {
    return new Promise((resolve) => {
      this.scheduler.schedule(resolve, this.config.SIMULATOR_REQUEST_TIMEOUT_MS);
    });
  }

  schedulePayment(payment: Payment): void {
    const behavior = getScenario(payment, this.config.SIMULATOR_SCENARIOS);
    this.schedule(`process:${payment.id}`, 0, async () => {
      const processed = await processPendingPayment(
        this.pool,
        payment.id,
        behavior,
        this.scheduler.now(),
      );
      if (processed) {
        this.cancel(`expire:${payment.id}`);
        const delay = behavior.deliveryScenario === 'DELAYED'
          ? this.config.SIMULATOR_WEBHOOK_DELAY_MS
          : 0;
        this.scheduleDelivery(processed.deliveryId, delay);
      }
    });
    const expirationDelay = Math.max(
      0,
      payment.created_at.getTime() + PAYMENT_EXPIRY_MS - this.scheduler.now().getTime(),
    );
    this.schedule(`expire:${payment.id}`, expirationDelay, async () => {
      const expired = await expirePendingPayment(
        this.pool,
        payment.id,
        behavior,
        this.scheduler.now(),
      );
      if (expired) {
        const delay = behavior.deliveryScenario === 'DELAYED'
          ? this.config.SIMULATOR_WEBHOOK_DELAY_MS
          : 0;
        this.scheduleDelivery(expired.deliveryId, delay);
      }
    });
  }

  async recover(): Promise<void> {
    const payments = await listPendingPayments(this.pool);
    for (const payment of payments) this.schedulePayment(payment);

    const result = await this.pool.query<DeliveryRow>(
      `SELECT id::text, event_id, payload, status, attempt_count, scenario_code,
              duplicate_sent, next_attempt_at
         FROM webhook_deliveries
        WHERE status = 'PENDING'
           OR (status = 'DELIVERED' AND scenario_code = 'DUPLICATE' AND duplicate_sent = false)`,
    );
    for (const delivery of result.rows) {
      const duplicate = delivery.status === 'DELIVERED';
      const delay = duplicate
        ? 0
        : delivery.scenario_code === 'DELAYED' && delivery.attempt_count === 0
          ? this.config.SIMULATOR_WEBHOOK_DELAY_MS
          : Math.max(0, delivery.next_attempt_at.getTime() - this.scheduler.now().getTime());
      this.scheduleDelivery(delivery.id, delay, duplicate);
    }
  }

  stop(): void {
    for (const cancel of this.scheduled.values()) cancel();
    this.scheduled.clear();
  }

  private cancel(key: string): void {
    this.scheduled.get(key)?.();
    this.scheduled.delete(key);
  }

  private scheduleDelivery(id: string, delayMs: number, duplicate = false): void {
    this.schedule(`delivery:${id}:${duplicate ? 'duplicate' : 'normal'}`, delayMs, async () => {
      const delivery = await claimDelivery(this.pool, id, duplicate);
      if (!delivery) return;

      const body = Buffer.from(JSON.stringify(delivery.payload), 'utf8');
      const target = new URL(this.config.PAYNUSA_WEBHOOK_URL);
      const path = `${target.pathname}${target.search}`;
      const now = this.scheduler.now();
      const timestamp = delivery.scenario_code === 'REPLAY'
        ? String(Math.floor((now.getTime() - 301_000) / 1000))
        : String(Math.floor(now.getTime() / 1000));
      const digest = signRequest(this.config.WEBHOOK_SECRET, timestamp, 'POST', path, body);
      const signature = delivery.scenario_code === 'INVALID_SIGNATURE'
        ? `v1=${digest[0] === '0' ? '1' : '0'}${digest.slice(1)}`
        : `v1=${digest}`;
      const controller = new AbortController();
      const timeout = this.scheduler.schedule(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
      let succeeded = false;
      let responseStatus: number | undefined;
      let errorCode: string | undefined;

      try {
        const response = await this.fetcher(target.href, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Timestamp': timestamp,
            'X-Signature': signature,
          },
          body,
          redirect: 'manual',
          signal: controller.signal,
        });
        responseStatus = response.status;
        succeeded = response.status >= 200 && response.status < 300;
      } catch (error) {
        const safeError = serializeError(error);
        errorCode = safeError.code ?? safeError.name;
      } finally {
        timeout();
      }

      const completedAt = this.scheduler.now();
      const retryDelay = await recordDeliveryResult(
        this.pool,
        delivery,
        succeeded,
        duplicate,
        completedAt,
      );
      if (retryDelay !== null) {
        this.scheduleDelivery(id, retryDelay);
      } else if (succeeded && !duplicate && delivery.scenario_code === 'DUPLICATE') {
        this.scheduleDelivery(id, 0, true);
      }
      if (!succeeded) {
        this.log.warn(
          {
            eventId: delivery.event_id,
            attempt: delivery.attempt_count,
            responseStatus,
            errorCode,
          },
          'pengiriman webhook gagal',
        );
      }
    });
  }

  private schedule(key: string, delayMs: number, action: () => Promise<void>): void {
    this.scheduled.get(key)?.();
    const cancel = this.scheduler.schedule(async () => {
      this.scheduled.delete(key);
      try {
        await action();
      } catch (error) {
        this.log.error(
          { error: serializeError(error) },
          'pekerjaan pembayaran gagal',
        );
      }
    }, delayMs);
    this.scheduled.set(key, cancel);
  }
}
