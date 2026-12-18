import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { createPool } from '../src/db.js';
import { createLogger } from '../src/logger.js';
import { migrate } from '../src/migrate.js';
import {
  PaymentRuntime,
  WEBHOOK_RETRY_DELAYS_MS,
  type TimerScheduler,
  type WebhookFetcher,
} from '../src/payment-runtime.js';
import { createPayment, getPaymentById } from '../src/payments.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('TEST_DATABASE_URL belum diisi (lihat .env.example)');

const bankApiSecret = randomBytes(32).toString('hex');
const webhookSecret = randomBytes(32).toString('hex');
const config: Config = {
  HOST: '127.0.0.1',
  PORT: 8600,
  DATABASE_URL: databaseUrl,
  TEST_DATABASE_URL: databaseUrl,
  BANK_API_SECRET: bankApiSecret,
  WEBHOOK_SECRET: webhookSecret,
  PAYNUSA_WEBHOOK_URL: 'http://127.0.0.1:8700/webhooks/bank',
  SIMULATOR_WEBHOOK_DELAY_MS: 60_000,
  SIMULATOR_REQUEST_TIMEOUT_MS: 30_000,
  SIMULATOR_SCENARIOS: false,
};
const pool = createPool(databaseUrl);
const testLogger = createLogger({ level: 'silent' });
const runtime = new PaymentRuntime(pool, config, undefined, async () => ({ status: 204 }), testLogger);
const app = createApp(pool, config, testLogger, runtime);

class FakeScheduler implements TimerScheduler {
  private currentTime = Date.now();
  private nextId = 0;
  private readonly tasks: Array<{
    id: number;
    at: number;
    callback: () => void | Promise<void>;
    cancelled: boolean;
  }> = [];

  now(): Date {
    return new Date(this.currentTime);
  }

  schedule(callback: () => void | Promise<void>, delayMs: number): () => void {
    const task = {
      id: this.nextId++,
      at: this.currentTime + delayMs,
      callback,
      cancelled: false,
    };
    this.tasks.push(task);
    return () => {
      task.cancelled = true;
    };
  }

  async advanceBy(delayMs: number): Promise<void> {
    const targetTime = this.currentTime + delayMs;
    while (true) {
      this.tasks.sort((left, right) => left.at - right.at || left.id - right.id);
      const task = this.tasks.find((candidate) => !candidate.cancelled && candidate.at <= targetTime);
      if (!task) break;
      task.cancelled = true;
      this.currentTime = task.at;
      await task.callback();
    }
    this.currentTime = targetTime;
  }
}

function signature(method: string, path: string, rawBody: string, timestamp: string): string {
  return `v1=${createHmac('sha256', bankApiSecret)
    .update(`${timestamp}.${method}.${path}.`)
    .update(rawBody)
    .digest('hex')}`;
}

function createScenarioRuntime(
  scheduler: FakeScheduler,
  fetcher: WebhookFetcher,
  overrides: Partial<Config> = {},
) {
  const scenarioConfig = { ...config, SIMULATOR_SCENARIOS: true, ...overrides };
  const scenarioRuntime = new PaymentRuntime(
    pool,
    scenarioConfig,
    scheduler,
    fetcher,
    testLogger,
  );
  scenarioRuntimes.add(scenarioRuntime);
  return { runtime: scenarioRuntime };
}

async function submitScenarioPayment(sourceAccount: string) {
  const result = await createPayment(pool, {
    reference: randomUUID(),
    source_account: sourceAccount,
    amount: '100000',
    currency: 'IDR',
  });
  return result.payment;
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
  runtime.stop();
  await pool.end();
});

afterEach(() => {
  for (const activeRuntime of scenarioRuntimes) activeRuntime.stop();
  scenarioRuntimes.clear();
});

const scenarioRuntimes = new Set<PaymentRuntime>();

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
  it('mencetak header signature valid tanpa mencetak secret', () => {
    const secret = randomBytes(32).toString('hex');
    const method = 'POST';
    const path = `/v1/payments?reference=${randomUUID()}`;
    const body = '{\n  "sample": true\n}';
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'src/sign.ts', method, path, body],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: { ...process.env, BANK_API_SECRET: secret },
      },
    );

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const lines = result.stdout.trim().split(/\r?\n/);
    expect(lines).toHaveLength(2);
    const timestamp = lines[0].replace('X-Timestamp: ', '');
    expect(timestamp).toMatch(/^[0-9]+$/);
    const expected = createHmac('sha256', secret)
      .update(`${timestamp}.${method}.${path}.${body}`)
      .digest('hex');
    expect(lines[1]).toBe(`X-Signature: v1=${expected}`);
    expect(result.stdout).not.toContain(secret);
  });

  it('menerima body JSON yang dikirim sebagai Base64', () => {
    const secret = randomBytes(32).toString('hex');
    const method = 'POST';
    const path = '/v1/payments';
    const body = JSON.stringify(paymentBody());
    const encodedBody = Buffer.from(body, 'utf8').toString('base64');
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'src/sign.ts', method, path, '--body-base64', encodedBody],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: { ...process.env, BANK_API_SECRET: secret },
      },
    );

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const lines = result.stdout.trim().split(/\r?\n/);
    const timestamp = lines[0].replace('X-Timestamp: ', '');
    const expected = createHmac('sha256', secret)
      .update(`${timestamp}.${method}.${path}.${body}`)
      .digest('hex');
    expect(lines[1]).toBe(`X-Signature: v1=${expected}`);
    expect(result.stdout).not.toContain(secret);
  });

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

  describe('skenario simulator dan webhook', () => {
    it('menjalankan alur normal pada rekening 0001', async () => {
      const scheduler = new FakeScheduler();
      const requests: Array<{ url: string; init: RequestInit }> = [];
      const { runtime: scenarioRuntime } = createScenarioRuntime(scheduler, async (url, init) => {
        requests.push({ url, init });
        return { status: 204 };
      });
      const payment = await submitScenarioPayment('1000000001');

      scenarioRuntime.schedulePayment(payment);
      await scheduler.advanceBy(0);

      expect(await getPaymentById(pool, payment.id)).toMatchObject({ status: 'SUCCEEDED' });
      expect(requests).toHaveLength(1);
      expect(requests[0].init.headers).toMatchObject({ 'Content-Type': 'application/json' });
      expect((await pool.query('SELECT status FROM webhook_deliveries WHERE payment_id = $1', [payment.id]))
        .rows[0].status).toBe('DELIVERED');
    });

    it.each([
      ['0002', 'INSUFFICIENT_FUNDS'],
      ['0003', 'ACCOUNT_BLOCKED'],
    ])('menghasilkan kegagalan simulasi %s', async (suffix, failureReason) => {
      const scheduler = new FakeScheduler();
      const { runtime: scenarioRuntime } = createScenarioRuntime(scheduler, async () => ({ status: 204 }));
      const payment = await submitScenarioPayment(`100000${suffix}`);

      scenarioRuntime.schedulePayment(payment);
      await scheduler.advanceBy(0);

      expect(await getPaymentById(pool, payment.id)).toMatchObject({
        status: 'FAILED',
        failure_reason: failureReason,
      });
    });

    it('mengirim webhook duplikat dengan event_id yang sama untuk 0004', async () => {
      const scheduler = new FakeScheduler();
      const sent: Array<Record<string, unknown>> = [];
      const { runtime: scenarioRuntime } = createScenarioRuntime(scheduler, async (_url, init) => {
        sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return { status: 204 };
      });
      const payment = await submitScenarioPayment('1000000004');

      scenarioRuntime.schedulePayment(payment);
      await scheduler.advanceBy(0);

      expect(sent).toHaveLength(2);
      expect(sent[1].event_id).toBe(sent[0].event_id);
      expect((await pool.query(
        'SELECT attempt_count, duplicate_sent FROM webhook_deliveries WHERE payment_id = $1',
        [payment.id],
      )).rows[0]).toEqual({ attempt_count: 2, duplicate_sent: true });
    });

    it('menunda webhook 0005 sesuai konfigurasi', async () => {
      const scheduler = new FakeScheduler();
      const sent: string[] = [];
      const { runtime: scenarioRuntime } = createScenarioRuntime(
        scheduler,
        async (url) => {
          sent.push(url);
          return { status: 204 };
        },
        { SIMULATOR_WEBHOOK_DELAY_MS: 5000 },
      );
      const payment = await submitScenarioPayment('1000000005');

      scenarioRuntime.schedulePayment(payment);
      await scheduler.advanceBy(0);
      expect(sent).toHaveLength(0);
      await scheduler.advanceBy(4999);
      expect(sent).toHaveLength(0);
      await scheduler.advanceBy(1);
      expect(sent).toHaveLength(1);
    });

    it('mengirim tanda tangan tidak valid untuk 0006', async () => {
      const scheduler = new FakeScheduler();
      let sentSignature = '';
      let sentTimestamp = '';
      let sentBody = '';
      const { runtime: scenarioRuntime } = createScenarioRuntime(scheduler, async (_url, init) => {
        const headers = init.headers as Record<string, string>;
        sentSignature = headers['X-Signature'];
        sentTimestamp = headers['X-Timestamp'];
        sentBody = String(init.body);
        return { status: 204 };
      });
      const payment = await submitScenarioPayment('1000000006');

      scenarioRuntime.schedulePayment(payment);
      await scheduler.advanceBy(0);

      expect(sentSignature).toMatch(/^v1=[0-9a-f]{64}$/);
      expect(sentSignature).not.toBe(
        `v1=${createHmac('sha256', webhookSecret)
          .update(`${sentTimestamp}.POST./webhooks/bank.${sentBody}`)
          .digest('hex')}`,
      );
    });

    it('menandatangani payload dengan nominal berbeda untuk 0007', async () => {
      const scheduler = new FakeScheduler();
      let sentPayload: Record<string, unknown> | undefined;
      let sentTimestamp = '';
      let sentSignature = '';
      const { runtime: scenarioRuntime } = createScenarioRuntime(scheduler, async (_url, init) => {
        const headers = init.headers as Record<string, string>;
        const body = String(init.body);
        sentPayload = JSON.parse(body) as Record<string, unknown>;
        sentTimestamp = headers['X-Timestamp'];
        sentSignature = headers['X-Signature'];
        expect(sentSignature).toBe(`v1=${createHmac('sha256', webhookSecret)
          .update(`${sentTimestamp}.POST./webhooks/bank.${body}`)
          .digest('hex')}`);
        return { status: 204 };
      });
      const payment = await submitScenarioPayment('1000000007');

      scenarioRuntime.schedulePayment(payment);
      await scheduler.advanceBy(0);

      expect(sentPayload?.amount).toBe('100001');
      expect(payment.amount).toBe('100000');
    });

    it('mengirim timestamp kedaluwarsa yang tetap ditandatangani untuk 0008', async () => {
      const scheduler = new FakeScheduler();
      let sentTimestamp = '';
      let sentSignature = '';
      let sentBody = '';
      const { runtime: scenarioRuntime } = createScenarioRuntime(scheduler, async (_url, init) => {
        const headers = init.headers as Record<string, string>;
        sentTimestamp = headers['X-Timestamp'];
        sentSignature = headers['X-Signature'];
        sentBody = String(init.body);
        return { status: 204 };
      });
      const payment = await submitScenarioPayment('1000000008');

      scenarioRuntime.schedulePayment(payment);
      await scheduler.advanceBy(0);

      expect(Number(sentTimestamp)).toBeLessThan(Math.floor(scheduler.now().getTime() / 1000) - 300);
      expect(sentSignature).toBe(`v1=${createHmac('sha256', webhookSecret)
        .update(`${sentTimestamp}.POST./webhooks/bank.${sentBody}`)
        .digest('hex')}`);
    });

    it('menunda respons HTTP skenario 0009 dengan scheduler yang diinjeksi', async () => {
      const scheduler = new FakeScheduler();
      const { runtime: scenarioRuntime } = createScenarioRuntime(
        scheduler,
        async () => ({ status: 204 }),
        { SIMULATOR_REQUEST_TIMEOUT_MS: 3000 },
      );
      const payment = await submitScenarioPayment('1000000009');
      expect(scenarioRuntime.shouldDelayRequestResponse(payment.source_account)).toBe(true);
      scenarioRuntime.schedulePayment(payment);
      let responseDelayResolved = false;
      const responseDelay = scenarioRuntime.delayScenarioResponse().then(() => {
        responseDelayResolved = true;
      });

      await scheduler.advanceBy(0);
      expect(await getPaymentById(pool, payment.id)).toMatchObject({ status: 'SUCCEEDED' });
      expect(responseDelayResolved).toBe(false);
      await scheduler.advanceBy(3000);
      await responseDelay;
      expect(responseDelayResolved).toBe(true);
      scenarioRuntime.stop();
    });

    it('menonaktifkan perilaku khusus ketika SIMULATOR_SCENARIOS=false', async () => {
      const scheduler = new FakeScheduler();
      const disabledConfig = { ...config, SIMULATOR_SCENARIOS: false };
      const scenarioRuntime = new PaymentRuntime(
        pool,
        disabledConfig,
        scheduler,
        async () => ({ status: 204 }),
        testLogger,
      );
      scenarioRuntimes.add(scenarioRuntime);
      const payment = await submitScenarioPayment('1000000002');

      scenarioRuntime.schedulePayment(payment);
      await scheduler.advanceBy(0);

      expect(await getPaymentById(pool, payment.id)).toMatchObject({ status: 'SUCCEEDED' });
      expect((await pool.query(
        'SELECT scenario_code FROM webhook_deliveries WHERE payment_id = $1',
        [payment.id],
      )).rows[0].scenario_code).toBe('NORMAL');
    });

    it('menjadwalkan lima retry dengan jeda kontrak', async () => {
      const scheduler = new FakeScheduler();
      const { runtime: scenarioRuntime } = createScenarioRuntime(scheduler, async () => ({ status: 500 }));
      const payment = await submitScenarioPayment('1000000001');
      scenarioRuntime.schedulePayment(payment);
      await scheduler.advanceBy(0);

      for (let attempt = 0; attempt < WEBHOOK_RETRY_DELAYS_MS.length; attempt += 1) {
        await scheduler.advanceBy(WEBHOOK_RETRY_DELAYS_MS[attempt]);
        const result = await pool.query(
          'SELECT attempt_count FROM webhook_deliveries WHERE payment_id = $1',
          [payment.id],
        );
        expect(result.rows[0].attempt_count).toBe(attempt + 2);
      }
      expect((await pool.query(
        'SELECT status, attempt_count FROM webhook_deliveries WHERE payment_id = $1',
        [payment.id],
      )).rows[0]).toEqual({ status: 'FAILED', attempt_count: 6 });
    });

    it('mengakhiri pembayaran PENDING setelah 24 jam dengan FAILED/EXPIRED', async () => {
      const scheduler = new FakeScheduler();
      const { runtime: scenarioRuntime } = createScenarioRuntime(scheduler, async () => ({ status: 204 }));
      const payment = await submitScenarioPayment('1000000001');
      await pool.query(
        'UPDATE payments SET created_at = $2 WHERE id = $1',
        [payment.id, new Date(scheduler.now().getTime() - 24 * 60 * 60 * 1000 - 1)],
      );

      scenarioRuntime.schedulePayment(payment);
      await scheduler.advanceBy(0);

      expect(await getPaymentById(pool, payment.id)).toMatchObject({
        status: 'FAILED',
        failure_reason: 'EXPIRED',
      });
      expect((await pool.query(
        'SELECT payload FROM webhook_deliveries WHERE payment_id = $1',
        [payment.id],
      )).rows[0].payload.failure_reason).toBe('EXPIRED');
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
