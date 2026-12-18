import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createPool } from '../src/db.js';
import { createLogger } from '../src/logger.js';
import { migrate } from '../src/migrate.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('TEST_DATABASE_URL belum diisi (lihat .env.example)');

const bankApiSecret = randomBytes(32).toString('hex');
const config = {
  HOST: '127.0.0.1',
  PORT: 8600,
  DATABASE_URL: databaseUrl,
  TEST_DATABASE_URL: databaseUrl,
  BANK_API_SECRET: bankApiSecret,
  WEBHOOK_SECRET: randomBytes(32).toString('hex'),
  PAYNUSA_WEBHOOK_URL: 'http://127.0.0.1:8700/webhooks/bank',
  SIMULATOR_SCENARIOS: false,
} as const;
const pool = createPool(databaseUrl);
const app = createApp(pool, config, createLogger({ level: 'silent' }));

function signature(method: string, path: string, rawBody: string, timestamp: string): string {
  return `v1=${createHmac('sha256', bankApiSecret)
    .update(`${timestamp}.${method}.${path}.`)
    .update(rawBody)
    .digest('hex')}`;
}

function signedPost(path: string, rawBody: string, timestamp = String(Math.floor(Date.now() / 1000))) {
  return request(app)
    .post(path)
    .set('X-Timestamp', timestamp)
    .set('X-Signature', signature('POST', path, rawBody, timestamp))
    .set('Content-Type', 'application/json')
    .send(rawBody);
}

function signedGet(path: string, timestamp = String(Math.floor(Date.now() / 1000))) {
  return request(app)
    .get(path)
    .set('X-Timestamp', timestamp)
    .set('X-Signature', signature('GET', path, '', timestamp));
}

function paymentBody(overrides: Partial<{
  reference: string;
  source_account: string;
  amount: string;
  currency: string;
}> = {}) {
  return {
    reference: randomUUID(),
    source_account: '1000000001',
    amount: '100000',
    currency: 'IDR',
    ...overrides,
  };
}

async function waitForPayment(paymentId: string): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const response = await signedGet(`/v1/payments/${paymentId}`);
    expect(response.status).toBe(200);
    if (response.body.status !== 'PENDING') return response.body as Record<string, unknown>;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Pembayaran masih PENDING setelah batas waktu tes');
}

beforeAll(async () => {
  await migrate(pool);
});

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  await pool.query('DELETE FROM webhook_deliveries');
  await pool.query('DELETE FROM payments');
  await pool.query(
    `UPDATE accounts
        SET balance = CASE WHEN account_number = $1 THEN 0 ELSE $2::bigint END`,
    ['PAYNUSA-CLEARING', '1000000'],
  );
});

describe('autentikasi HMAC', () => {
  it('menolak request tanpa header tanda tangan (401)', async () => {
    const body = paymentBody();
    const response = await request(app).post('/v1/payments').send(body);
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: { code: 'INVALID_SIGNATURE' } });
  });

  it('menolak tanda tangan yang salah (401)', async () => {
    const rawBody = JSON.stringify(paymentBody());
    const response = await request(app)
      .post('/v1/payments')
      .set('X-Timestamp', String(Math.floor(Date.now() / 1000)))
      .set('X-Signature', `v1=${'0'.repeat(64)}`)
      .set('Content-Type', 'application/json')
      .send(rawBody);
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: { code: 'INVALID_SIGNATURE' } });
  });

  it('menolak timestamp yang lebih dari lima menit (401)', async () => {
    const timestamp = String(Math.floor(Date.now() / 1000) - 301);
    const rawBody = JSON.stringify(paymentBody());
    const response = await signedPost('/v1/payments', rawBody, timestamp);
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: { code: 'INVALID_SIGNATURE' } });
  });

  it('memverifikasi byte body mentah sebelum mem-parse JSON', async () => {
    const rawBody = JSON.stringify(paymentBody(), null, 2);
    const response = await signedPost('/v1/payments', rawBody);
    expect(response.status).toBe(202);
    const finalPayment = await waitForPayment(response.body.payment_id);
    expect(finalPayment.status).toBe('SUCCEEDED');
  });
});

describe('API pembayaran', () => {
  it('menyediakan rekening sumber sintetis dan rekening penampungan', async () => {
    const result = await pool.query(
      'SELECT account_number FROM accounts ORDER BY account_number',
    );
    const expected = Array.from({ length: 9 }, (_, index) => `100000000${index + 1}`);
    expected.push('PAYNUSA-CLEARING');
    expect(result.rows.map((row: { account_number: string }) => row.account_number)).toEqual(expected);
  });

  it('menerima reference sama sekali dan hanya mendebit saldo sekali', async () => {
    const body = paymentBody();
    const rawBody = JSON.stringify(body);
    const first = await signedPost('/v1/payments', rawBody);
    expect(first.status).toBe(202);
    expect(first.body.status).toBe('PENDING');

    const duplicate = await signedPost('/v1/payments', rawBody);
    expect(duplicate.status).toBe(200);
    expect(duplicate.body.payment_id).toBe(first.body.payment_id);

    const payment = await waitForPayment(first.body.payment_id);
    expect(payment.status).toBe('SUCCEEDED');

    const byReference = await signedGet(`/v1/payments?reference=${body.reference}`);
    expect(byReference.status).toBe(200);
    expect(byReference.body.payment_id).toBe(first.body.payment_id);

    const totals = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM payments WHERE reference = $1) AS payments,
         (SELECT balance::text FROM accounts WHERE account_number = $2) AS source_balance,
         (SELECT balance::text FROM accounts WHERE account_number = $3) AS clearing_balance`,
      [body.reference, body.source_account, 'PAYNUSA-CLEARING'],
    );
    expect(totals.rows[0]).toEqual({
      payments: 1,
      source_balance: '900000',
      clearing_balance: '100000',
    });
  });

  it('menolak reference yang sama dengan isi berbeda (409)', async () => {
    const body = paymentBody();
    const first = await signedPost('/v1/payments', JSON.stringify(body));
    expect(first.status).toBe(202);

    const changed = { ...body, amount: '200000' };
    const conflict = await signedPost('/v1/payments', JSON.stringify(changed));
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('REFERENCE_CONFLICT');
    await waitForPayment(first.body.payment_id);
  });

  it('menolak nominal tidak valid (400)', async () => {
    const body = paymentBody({ amount: '0' });
    const response = await signedPost('/v1/payments', JSON.stringify(body));
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION');
  });

  it('menolak rekening sumber yang tidak ada (404)', async () => {
    const body = paymentBody({ source_account: '9999999999' });
    const response = await signedPost('/v1/payments', JSON.stringify(body));
    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('ACCOUNT_NOT_FOUND');
  });

  it('menolak dana tidak cukup dan saldo rekening tidak pernah minus', async () => {
    const body = paymentBody({ amount: '1000001' });
    const accepted = await signedPost('/v1/payments', JSON.stringify(body));
    expect(accepted.status).toBe(202);

    const payment = await waitForPayment(accepted.body.payment_id);
    expect(payment.status).toBe('FAILED');
    expect(payment.failure_reason).toBe('INSUFFICIENT_FUNDS');

    const balances = await pool.query(
      `SELECT account_number, balance::text AS balance
         FROM accounts
        WHERE account_number = ANY($1::text[])
        ORDER BY account_number`,
      [[body.source_account, 'PAYNUSA-CLEARING']],
    );
    expect(balances.rows).toEqual([
      { account_number: '1000000001', balance: '1000000' },
      { account_number: 'PAYNUSA-CLEARING', balance: '0' },
    ]);
  });
});
