import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';
export type PaymentFailureReason =
  | 'INSUFFICIENT_FUNDS'
  | 'ACCOUNT_NOT_FOUND'
  | 'ACCOUNT_BLOCKED';

export interface PaymentRequest {
  reference: string;
  source_account: string;
  amount: string;
  currency: 'IDR';
}

export interface Payment {
  id: string;
  reference: string;
  source_account: string;
  amount: string;
  currency: string;
  status: PaymentStatus;
  failure_reason: PaymentFailureReason | null;
  created_at: Date;
  updated_at: Date;
}

export class PaymentError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PaymentError';
  }
}

interface PaymentRow {
  id: string;
  reference: string;
  source_account: string;
  amount: string;
  currency: string;
  status: PaymentStatus;
  failure_reason: PaymentFailureReason | null;
  request_hash: string;
  created_at: Date;
  updated_at: Date;
}

interface AccountRow {
  account_number: string;
  status: 'ACTIVE' | 'BLOCKED';
  balance: string;
}

export interface PaymentResult {
  payment: Payment;
  replayed: boolean;
}

const PAYMENT_COLUMNS = `id::text, reference::text, source_account, amount::text,
                        currency, status, failure_reason, request_hash, created_at, updated_at`;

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

function hashRequest(input: PaymentRequest): string {
  return createHash('sha256')
    .update(JSON.stringify({
      reference: input.reference,
      source_account: input.source_account,
      amount: input.amount,
      currency: input.currency,
    }))
    .digest('hex');
}

function toPayment(row: PaymentRow): Payment {
  return {
    id: row.id,
    reference: row.reference,
    source_account: row.source_account,
    amount: row.amount,
    currency: row.currency.trim(),
    status: row.status,
    failure_reason: row.failure_reason,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function findByReference(client: PoolClient, reference: string): Promise<PaymentRow | undefined> {
  const result = await client.query<PaymentRow>(
    `SELECT ${PAYMENT_COLUMNS} FROM payments WHERE reference = $1`,
    [reference],
  );
  return result.rows[0];
}

function replayResult(row: PaymentRow | undefined, requestHash: string): PaymentResult {
  if (!row) {
    throw new Error('Pembayaran idempoten tidak ditemukan setelah konflik referensi');
  }
  if (row.request_hash !== requestHash) {
    throw new PaymentError(409, 'REFERENCE_CONFLICT', 'Reference sudah dipakai dengan isi berbeda');
  }
  return { payment: toPayment(row), replayed: true };
}

export async function createPayment(pool: Pool, input: PaymentRequest): Promise<PaymentResult> {
  const requestHash = hashRequest(input);
  return withTransaction(pool, async (client) => {
    const existing = await findByReference(client, input.reference);
    if (existing) return replayResult(existing, requestHash);

    const account = await client.query(
      'SELECT 1 FROM accounts WHERE account_number = $1',
      [input.source_account],
    );
    if (!account.rowCount) {
      throw new PaymentError(404, 'ACCOUNT_NOT_FOUND', 'Rekening sumber tidak ditemukan');
    }

    const inserted = await client.query<PaymentRow>(
      `INSERT INTO payments (reference, source_account, amount, currency, request_hash)
       VALUES ($1, $2, $3::bigint, $4, $5)
       ON CONFLICT (reference) DO NOTHING
       RETURNING ${PAYMENT_COLUMNS}`,
      [input.reference, input.source_account, input.amount, input.currency, requestHash],
    );

    if (!inserted.rowCount) {
      return replayResult(await findByReference(client, input.reference), requestHash);
    }
    return { payment: toPayment(inserted.rows[0]), replayed: false };
  });
}

export async function getPaymentById(pool: Pool, id: string): Promise<Payment | null> {
  const result = await pool.query<PaymentRow>(
    `SELECT ${PAYMENT_COLUMNS} FROM payments WHERE id = $1`,
    [id],
  );
  return result.rows[0] ? toPayment(result.rows[0]) : null;
}

export async function getPaymentByReference(pool: Pool, reference: string): Promise<Payment | null> {
  const result = await pool.query<PaymentRow>(
    `SELECT ${PAYMENT_COLUMNS} FROM payments WHERE reference = $1`,
    [reference],
  );
  return result.rows[0] ? toPayment(result.rows[0]) : null;
}

export async function processPendingPayment(pool: Pool, id: string): Promise<void> {
  await withTransaction(pool, async (client) => {
    const result = await client.query<PaymentRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM payments WHERE id = $1 FOR UPDATE`,
      [id],
    );
    const payment = result.rows[0];
    if (!payment || payment.status !== 'PENDING') return;

    const accountNumbers = [...new Set([payment.source_account, 'PAYNUSA-CLEARING'])].sort();
    const accountsResult = await client.query<AccountRow>(
      `SELECT account_number, status, balance::text AS balance
         FROM accounts
        WHERE account_number = ANY($1::text[])
        ORDER BY account_number
        FOR UPDATE`,
      [accountNumbers],
    );
    const source = accountsResult.rows.find((account) => account.account_number === payment.source_account);
    const clearing = accountsResult.rows.find((account) => account.account_number === 'PAYNUSA-CLEARING');
    if (!source || !clearing) {
      throw new Error('Rekening pembayaran tidak tersedia');
    }

    if (source.status !== 'ACTIVE') {
      await client.query(
        `UPDATE payments
            SET status = 'FAILED', failure_reason = 'ACCOUNT_BLOCKED', updated_at = now()
          WHERE id = $1`,
        [id],
      );
      return;
    }

    if (BigInt(source.balance) < BigInt(payment.amount)) {
      await client.query(
        `UPDATE payments
            SET status = 'FAILED', failure_reason = 'INSUFFICIENT_FUNDS', updated_at = now()
          WHERE id = $1`,
        [id],
      );
      return;
    }

    await client.query(
      'UPDATE accounts SET balance = balance - $1::bigint WHERE account_number = $2',
      [payment.amount, payment.source_account],
    );
    await client.query(
      'UPDATE accounts SET balance = balance + $1::bigint WHERE account_number = $2',
      [payment.amount, 'PAYNUSA-CLEARING'],
    );
    await client.query(
      `UPDATE payments
          SET status = 'SUCCEEDED', updated_at = now()
        WHERE id = $1`,
      [id],
    );
  });
}
