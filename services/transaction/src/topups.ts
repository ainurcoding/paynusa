import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export type TopupStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'EXPIRED';

export interface Topup {
  id: string;
  user_id: string;
  idempotency_key: string;
  request_hash: string;
  amount: string;
  source_account_number: string;
  bank_payment_id: string | null;
  status: TopupStatus;
  failure_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface CreateTopupInput {
  userId: string;
  idempotencyKey: string;
  amount: number;
  sourceAccountNumber: string;
}

export class TopupError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TopupError';
  }
}

export class DailyLimitError extends TopupError {
  constructor() {
    super(422, 'DAILY_LIMIT_EXCEEDED', 'Batas top-up harian terlampaui');
    this.name = 'DailyLimitError';
  }
}

const TOPUP_COLUMNS = `id::text, user_id, idempotency_key, request_hash, amount::text,
                       source_account_number, bank_payment_id, status, failure_reason,
                       created_at, updated_at`;
const DAILY_LIMIT = 20_000_000n;

function requestHash(input: Pick<CreateTopupInput, 'amount' | 'sourceAccountNumber'>): string {
  return createHash('sha256')
    .update(JSON.stringify({
      amount: input.amount,
      sourceAccountNumber: input.sourceAccountNumber,
    }))
    .digest('hex');
}

function toTopup(row: Topup): Topup {
  return {
    ...row,
    amount: row.amount.toString(),
  };
}

function jakartaDate(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((value) => value.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

async function withTransaction<T>(pool: Pool, action: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function replay(row: Topup, hash: string): { topup: Topup; replayed: true } {
  if (row.request_hash !== hash) {
    throw new TopupError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key dipakai dengan body berbeda');
  }
  return { topup: toTopup(row), replayed: true };
}

export async function findTopupByIdempotency(
  pool: Pool,
  userId: string,
  idempotencyKey: string,
  input: Pick<CreateTopupInput, 'amount' | 'sourceAccountNumber'>,
): Promise<{ topup: Topup; replayed: true } | null> {
  const result = await pool.query<Topup>(
    `SELECT ${TOPUP_COLUMNS} FROM topups WHERE user_id = $1 AND idempotency_key = $2`,
    [userId, idempotencyKey],
  );
  const row = result.rows[0];
  return row ? replay(row, requestHash(input)) : null;
}

export async function createTopup(
  pool: Pool,
  input: CreateTopupInput,
  now: Date = new Date(),
): Promise<{ topup: Topup; replayed: boolean }> {
  const hash = requestHash(input);
  return withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`topup:${input.userId}`]);
    const existing = await client.query<Topup>(
      `SELECT ${TOPUP_COLUMNS} FROM topups
        WHERE user_id = $1 AND idempotency_key = $2
        FOR UPDATE`,
      [input.userId, input.idempotencyKey],
    );
    if (existing.rows[0]) return replay(existing.rows[0], hash);

    const total = await client.query<{ total: string }>(
      `SELECT COALESCE(SUM(amount), 0)::text AS total
         FROM topups
        WHERE user_id = $1
          AND status IN ('PENDING', 'SUCCEEDED')
          AND created_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Jakarta')
          AND created_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Jakarta')`,
      [input.userId, jakartaDate(now)],
    );
    if (BigInt(total.rows[0].total) + BigInt(input.amount) > DAILY_LIMIT) {
      throw new DailyLimitError();
    }

    const inserted = await client.query<Topup>(
      `INSERT INTO topups (id, user_id, idempotency_key, request_hash, amount, source_account_number)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${TOPUP_COLUMNS}`,
      [
        randomUUID(),
        input.userId,
        input.idempotencyKey,
        hash,
        input.amount,
        input.sourceAccountNumber,
      ],
    );
    return { topup: toTopup(inserted.rows[0]), replayed: false };
  });
}

export async function getTopup(pool: Pool, id: string, userId: string): Promise<Topup | null> {
  const result = await pool.query<Topup>(
    `SELECT ${TOPUP_COLUMNS} FROM topups WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  return result.rows[0] ? toTopup(result.rows[0]) : null;
}

export async function setBankPaymentId(pool: Pool, id: string, paymentId: string): Promise<void> {
  await pool.query(
    `UPDATE topups
        SET bank_payment_id = $2, updated_at = now()
      WHERE id = $1 AND status = 'PENDING' AND bank_payment_id IS NULL`,
    [id, paymentId],
  );
}

export async function getTopupByReference(pool: Pool, id: string): Promise<Topup | null> {
  const result = await pool.query<Topup>(`SELECT ${TOPUP_COLUMNS} FROM topups WHERE id = $1`, [id]);
  return result.rows[0] ? toTopup(result.rows[0]) : null;
}

export async function hasWebhookEvent(pool: Pool, eventId: string): Promise<boolean> {
  const result = await pool.query('SELECT 1 FROM webhook_events WHERE event_id = $1', [eventId]);
  return result.rowCount !== 0;
}

export async function recordWebhookEvent(
  pool: Pool,
  eventId: string,
  topupId: string | null,
): Promise<void> {
  await pool.query(
    `INSERT INTO webhook_events (event_id, topup_id)
     VALUES ($1, $2)
     ON CONFLICT (event_id) DO NOTHING`,
    [eventId, topupId],
  );
}

export async function finalizeTopup(
  pool: Pool,
  id: string,
  status: Exclude<TopupStatus, 'PENDING'>,
  failureReason: string | null,
  eventId: string,
): Promise<void> {
  await withTransaction(pool, async (client) => {
    const existingEvent = await client.query('SELECT 1 FROM webhook_events WHERE event_id = $1', [eventId]);
    if (existingEvent.rowCount) return;

    await client.query(
      `UPDATE topups
          SET status = CASE WHEN status = 'PENDING' OR (status = 'EXPIRED' AND $2 = 'SUCCEEDED')
                            THEN $2 ELSE status END,
              failure_reason = CASE WHEN status = 'PENDING' OR (status = 'EXPIRED' AND $2 = 'SUCCEEDED')
                                    THEN $3 ELSE failure_reason END,
              updated_at = now()
        WHERE id = $1`,
      [id, status, failureReason],
    );
    await client.query(
      `INSERT INTO webhook_events (event_id, topup_id) VALUES ($1, $2)
       ON CONFLICT (event_id) DO NOTHING`,
      [eventId, id],
    );
  });
}

export async function listTopupsForReconciliation(pool: Pool): Promise<Topup[]> {
  const result = await pool.query<Topup>(
    `SELECT ${TOPUP_COLUMNS}
       FROM topups
      WHERE status IN ('PENDING', 'EXPIRED')
        AND bank_payment_id IS NOT NULL
      ORDER BY created_at`,
  );
  return result.rows.map(toTopup);
}

export async function expireTopup(pool: Pool, id: string, now: Date = new Date()): Promise<void> {
  await pool.query(
    `UPDATE topups
        SET status = 'EXPIRED',
            failure_reason = 'EXPIRED',
            updated_at = $2
      WHERE id = $1 AND status = 'PENDING'`,
    [id, now],
  );
}
