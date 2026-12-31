import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type TransactionDependencies } from '../src/app.js';
import type { Config } from '../src/config.js';
import { createPool } from '../src/db.js';
import { createLogger } from '../src/logger.js';
import { migrate } from '../src/migrate.js';
import { createTestJwtIssuer } from './jwt-helper.js';
import type { BankPayment } from '../src/bank-client.js';
import type { WalletAccount, JournalInput } from '../src/wallet-client.js';
import { reconcileTopups } from '../src/reconcile.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('TEST_DATABASE_URL belum diisi (lihat .env.example)');

const config: Config = {
  HOST: '127.0.0.1',
  PORT: 8700,
  DATABASE_URL: databaseUrl,
  TEST_DATABASE_URL: databaseUrl,
  BANK_BASE_URL: 'http://127.0.0.1:8600',
  BANK_API_SECRET: randomBytes(32).toString('hex'),
  WEBHOOK_SECRET: randomBytes(32).toString('hex'),
  WALLET_BASE_URL: 'http://127.0.0.1:8500',
  AUTH_JWKS_URL: 'http://127.0.0.1:8400/.well-known/jwks.json',
  JWT_ISSUER: 'paynusa-auth',
  JWT_AUDIENCE: 'paynusa',
};
const pool = createPool(databaseUrl);
const log = createLogger({ level: 'silent' });
const userId = 'synthetic-user';
const testJwt = await createTestJwtIssuer();
const walletAccountId = randomUUID();
const clearingAccountId = randomUUID();
const fakeAccounts: WalletAccount[] = [
  {
    id: walletAccountId,
    ownerRef: userId,
    type: 'WALLET_USER',
    currency: 'IDR',
    status: 'ACTIVE',
    balance: '0',
  },
  {
    id: clearingAccountId,
    ownerRef: 'bank-nusantara',
    type: 'TOPUP_CLEARING',
    currency: 'IDR',
    status: 'ACTIVE',
    balance: '0',
  },
];

let bankCalls: Array<Record<string, string>>;
let journals: JournalInput[];
let walletHasAccount: boolean;
let bankCreateError: Error | undefined;
let bankPaymentStatus: BankPayment['status'];
let dependencies: TransactionDependencies;
let app: ReturnType<typeof createApp>;

function resetDependencies(): void {
  bankCalls = [];
  journals = [];
  walletHasAccount = true;
  bankCreateError = undefined;
  bankPaymentStatus = 'SUCCEEDED';
  dependencies = {
    bank: {
      createPayment: async (input) => {
        bankCalls.push(input);
        if (bankCreateError) throw bankCreateError;
        return { paymentId: `pay_${input.reference}` };
      },
      getPayment: async (paymentId) => ({
        payment_id: paymentId,
        reference: paymentId.slice(4),
        source_account: '1000000001',
        amount: '100000',
        currency: 'IDR',
        status: bankPaymentStatus,
        failure_reason: null,
        updated_at: new Date().toISOString(),
      }),
    },
    wallet: {
      listAccounts: async (ownerRef, type) => {
        if (ownerRef === userId && type === 'WALLET_USER') {
          return walletHasAccount ? [fakeAccounts[0]] : [];
        }
        return [fakeAccounts[1]];
      },
      postJournal: async (input) => {
        journals.push(input);
      },
    },
  };
  app = createApp(pool, config, log, dependencies, testJwt.resolveKey);
}

function body(overrides: Partial<{ amount: number; sourceAccountNumber: string }> = {}) {
  return { amount: 100_000, sourceAccountNumber: '1000000001', ...overrides };
}

async function postTopup(
  input: object = body(),
  idempotencyKey = `topup-${randomUUID()}`,
  user = userId,
) {
  const token = await testJwt.issueToken(user);
  return request(app)
    .post('/v1/topups')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', idempotencyKey)
    .set('Content-Type', 'application/json')
    .send(input);
}

async function getTopup(id: string, user = userId) {
  const token = await testJwt.issueToken(user);
  return request(app)
    .get(`/v1/topups/${id}`)
    .set('Authorization', `Bearer ${token}`);
}

function signWebhook(rawBody: string, timestamp: string): string {
  return `v1=${createHmac('sha256', config.WEBHOOK_SECRET)
    .update(`${timestamp}.POST./webhooks/bank.${rawBody}`)
    .digest('hex')}`;
}

function expectUnauthenticated(response: { status: number; body: { error?: { code?: string } } }): void {
  expect(response.status).toBe(401);
  expect(response.body.error?.code).toBe('UNAUTHENTICATED');
}

async function postSuccessWebhook(topupId: string, amount: string, eventId = `evt_${randomUUID()}`) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const rawBody = JSON.stringify({
    event_id: eventId,
    event_type: 'payment.succeeded',
    payment_id: `pay_${topupId}`,
    reference: topupId,
    amount,
    currency: 'IDR',
    status: 'SUCCEEDED',
    failure_reason: null,
    occurred_at: new Date().toISOString(),
  });
  return request(app)
    .post('/webhooks/bank')
    .set('Content-Type', 'application/json')
    .set('X-Timestamp', timestamp)
    .set('X-Signature', signWebhook(rawBody, timestamp))
    .send(rawBody);
}

async function postRawWebhook(
  topupId: string,
  overrides: Partial<{
    eventId: string;
    amount: string;
    status: 'SUCCEEDED' | 'FAILED';
    failureReason: string | null;
  }>,
  options: { timestamp?: string; signature?: string } = {},
) {
  const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000));
  const rawBody = JSON.stringify({
    event_id: overrides.eventId ?? `evt_${randomUUID()}`,
    event_type: overrides.status === 'FAILED' ? 'payment.failed' : 'payment.succeeded',
    payment_id: `pay_${topupId}`,
    reference: topupId,
    amount: overrides.amount ?? '100000',
    currency: 'IDR',
    status: overrides.status ?? 'SUCCEEDED',
    failure_reason: overrides.failureReason ?? null,
    occurred_at: new Date().toISOString(),
  });
  const signature = options.signature ?? signWebhook(rawBody, timestamp);
  return request(app)
    .post('/webhooks/bank')
    .set('Content-Type', 'application/json')
    .set('X-Timestamp', timestamp)
    .set('X-Signature', signature)
    .send(rawBody);
}

beforeAll(async () => {
  await migrate(pool);
});

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  await pool.query('TRUNCATE webhook_events, topups CASCADE');
  resetDependencies();
});

describe('Autentikasi JWT', () => {
  it('menolak request top-up dan pembacaan status tanpa Bearer token, termasuk header lama', async () => {
    const postWithoutToken = await request(app)
      .post('/v1/topups')
      .set('Idempotency-Key', 'missing-token-key')
      .send(body());
    expectUnauthenticated(postWithoutToken);

    const legacyHeader = await request(app)
      .post('/v1/topups')
      .set('X-User-Id', userId)
      .set('Idempotency-Key', 'legacy-user-key')
      .send(body());
    expectUnauthenticated(legacyHeader);

    const getWithoutToken = await request(app).get(`/v1/topups/${randomUUID()}`);
    expectUnauthenticated(getWithoutToken);
  });

  it.each([
    ['token kedaluwarsa', { expiresAt: Math.floor(Date.now() / 1000) - 1 }],
    ['tanda tangan salah', { signingKey: 'different' as const }],
    ['issuer salah', { issuer: 'issuer-lain' }],
    ['audience salah', { audience: 'audience-lain' }],
    ['token MFA, bukan access token', { tokenUse: 'mfa' }],
  ])('menolak %s', async (_label, options) => {
    const token = await testJwt.issueToken(userId, options);
    const response = await request(app)
      .get(`/v1/topups/${randomUUID()}`)
      .set('Authorization', `Bearer ${token}`);
    expectUnauthenticated(response);
  });

  it('menolak algoritma none dan HS256', async () => {
    const unsigned = await request(app)
      .get(`/v1/topups/${randomUUID()}`)
      .set('Authorization', `Bearer ${testJwt.issueUnsignedToken(userId)}`);
    expectUnauthenticated(unsigned);

    const hmacToken = await testJwt.issueToken(userId, { algorithm: 'HS256' });
    const hmac = await request(app)
      .get(`/v1/topups/${randomUUID()}`)
      .set('Authorization', `Bearer ${hmacToken}`);
    expectUnauthenticated(hmac);
  });

  it('menolak token yang formatnya rusak tanpa membocorkan detail', async () => {
    const response = await request(app)
      .post('/v1/topups')
      .set('Authorization', 'Bearer token-rusak')
      .set('Idempotency-Key', 'malformed-token-key')
      .send(body());
    expectUnauthenticated(response);
    expect(response.body.error.message).toBe('Autentikasi diperlukan');
  });

  it('membiarkan health, readiness, dan webhook tidak memerlukan JWT', async () => {
    expect((await request(app).get('/health')).status).toBe(200);
    expect((await request(app).get('/ready')).status).toBe(200);
    const webhook = await request(app).post('/webhooks/bank')
      .set('Content-Type', 'application/json')
      .send('{}');
    expect(webhook.status).toBe(401);
    expect(webhook.body.error.code).toBe('INVALID_SIGNATURE');
  });
});

describe('POST /v1/topups', () => {
  it('membuat top-up PENDING dan meneruskan reference, nominal, serta rekening ke Bank', async () => {
    const response = await postTopup(body(), 'topup-key-0001');

    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({
      status: 'PENDING',
      amount: 100_000,
      sourceAccountNumber: '1000000001',
    });
    expect(response.body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(bankCalls).toEqual([{
      reference: response.body.id,
      source_account: '1000000001',
      amount: '100000',
      currency: 'IDR',
    }]);
  });

  it('menolak nominal di atas batas per transaksi', async () => {
    const response = await postTopup(body({ amount: 5_000_001 }));
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('AMOUNT_LIMIT_EXCEEDED');
    expect(bankCalls).toHaveLength(0);
  });

  it('menegakkan batas total harian Asia/Jakarta untuk PENDING dan SUCCEEDED', async () => {
    for (let index = 0; index < 4; index += 1) {
      const response = await postTopup(body({ amount: 5_000_000 }), `daily-limit-${index}`);
      expect(response.status).toBe(202);
    }

    const overLimit = await postTopup(body({ amount: 1 }), 'daily-limit-over');
    expect(overLimit.status).toBe(422);
    expect(overLimit.body.error.code).toBe('DAILY_LIMIT_EXCEEDED');
    expect(bankCalls).toHaveLength(4);
  });

  it('menegakkan batas harian saat beberapa permintaan datang bersamaan', async () => {
    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        postTopup(body({ amount: 5_000_000 }), `concurrent-limit-${index}`)),
    );
    expect(responses.filter((response) => response.status === 202)).toHaveLength(4);
    expect(responses.filter((response) => response.status === 422)).toHaveLength(1);
    expect((await pool.query('SELECT count(*)::int AS count FROM topups')).rows[0].count).toBe(4);
  });

  it('mengembalikan top-up yang sama untuk replay dan menolak body berbeda', async () => {
    const originalBody = body();
    const first = await postTopup(originalBody, 'idempotency-key-01');
    const replay = await postTopup(originalBody, 'idempotency-key-01');
    const conflict = await postTopup(body({ amount: 200_000 }), 'idempotency-key-01');

    expect(first.status).toBe(202);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(bankCalls).toHaveLength(1);
    expect((await pool.query('SELECT count(*)::int AS count FROM topups')).rows[0].count).toBe(1);
  });

  it('membiarkan status PENDING saat pemanggilan Bank timeout atau gagal jaringan', async () => {
    bankCreateError = Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    const response = await postTopup(body(), 'timeout-key-0001');

    expect(response.status).toBe(202);
    expect(response.body.status).toBe('PENDING');
    const fetched = await getTopup(response.body.id);
    expect(fetched.status).toBe(200);
    expect(fetched.body.status).toBe('PENDING');
    expect(fetched.body.bankPaymentId).toBeNull();
  });

  it('menolak body asing, user kosong, dan pengguna tanpa wallet', async () => {
    const extraField = await postTopup({ ...body(), extra: true });
    expect(extraField.status).toBe(400);
    expect(extraField.body.error.code).toBe('VALIDATION_ERROR');

    const token = await testJwt.issueToken(userId);
    const invalidJson = await request(app)
      .post('/v1/topups')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', 'invalid-json-key')
      .set('Content-Type', 'application/json')
      .send('{ rusak');
    expect(invalidJson.status).toBe(400);
    expect(invalidJson.body.error.code).toBe('VALIDATION_ERROR');

    walletHasAccount = false;
    const missingWallet = await postTopup(body(), 'wallet-missing-key');
    expect(missingWallet.status).toBe(422);
    expect(missingWallet.body.error.code).toBe('WALLET_NOT_FOUND');
    expect(bankCalls).toHaveLength(0);
  });
});

describe('GET /v1/topups/:id dan webhook bank', () => {
  it('hanya mengembalikan top-up milik pengguna yang meminta', async () => {
    const created = await postTopup(body(), 'owner-check-key');
    const ownTopup = await getTopup(created.body.id);
    const otherOwner = await getTopup(created.body.id, 'different-user');

    expect(ownTopup.status).toBe(200);
    expect(ownTopup.body).toMatchObject({
      id: created.body.id,
      bankPaymentId: `pay_${created.body.id}`,
      amount: 100_000,
    });
    expect(otherOwner.status).toBe(404);
    expect(otherOwner.body.error.code).toBe('TOPUP_NOT_FOUND');
  });

  it('memverifikasi webhook, mengecek status bank, mencatat event, dan mengkredit wallet idempoten', async () => {
    const created = await postTopup(body(), 'webhook-key-0001');
    const first = await postSuccessWebhook(created.body.id, '100000', 'evt-topup-success-01');
    const duplicate = await postSuccessWebhook(created.body.id, '100000', 'evt-topup-success-01');

    expect(first.status).toBe(200);
    expect(duplicate.status).toBe(200);
    expect(journals).toHaveLength(1);
    expect(journals[0]).toMatchObject({
      idempotencyKey: `topup:${created.body.id}`,
      transactionRef: created.body.id,
      kind: 'TOPUP',
      lines: [
        { accountId: clearingAccountId, direction: 'DEBIT', amount: '100000' },
        { accountId: walletAccountId, direction: 'CREDIT', amount: '100000' },
      ],
    });
    const topup = await getTopup(created.body.id);
    expect(topup.body.status).toBe('SUCCEEDED');
    expect((await pool.query('SELECT count(*)::int AS count FROM webhook_events')).rows[0].count).toBe(1);
  });

  it('menolak signature webhook yang tidak valid', async () => {
    const response = await request(app)
      .post('/webhooks/bank')
      .set('Content-Type', 'application/json')
      .set('X-Timestamp', String(Math.floor(Date.now() / 1000)))
      .set('X-Signature', `v1=${'0'.repeat(64)}`)
      .send('{}');

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('INVALID_SIGNATURE');
  });

  it('menolak timestamp webhook yang kedaluwarsa (TM-13)', async () => {
    const created = await postTopup(body(), 'expired-timestamp-key');
    const timestamp = String(Math.floor(Date.now() / 1000) - 301);
    const response = await postRawWebhook(created.body.id, { eventId: 'evt-old-timestamp' }, {
      timestamp,
      signature: signWebhook(JSON.stringify({
        event_id: 'evt-old-timestamp',
        event_type: 'payment.succeeded',
        payment_id: `pay_${created.body.id}`,
        reference: created.body.id,
        amount: '100000',
        currency: 'IDR',
        status: 'SUCCEEDED',
        failure_reason: null,
        occurred_at: new Date().toISOString(),
      }), timestamp),
    });

    expect(response.status).toBe(401);
  });

  it('menolak replay event yang sama meskipun tanda tangan sah (TM-13)', async () => {
    const created = await postTopup(body(), 'replay-event-key');
    const first = await postRawWebhook(created.body.id, { eventId: 'evt-replay-same' });
    const replay = await postRawWebhook(created.body.id, { eventId: 'evt-replay-same' });

    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(journals).toHaveLength(1);
  });

  it('menolak webhook dengan nominal berbeda dan mencatat event (TM-12)', async () => {
    const created = await postTopup(body(), 'amount-mismatch-key');
    const response = await postRawWebhook(created.body.id, {
      eventId: 'evt-amount-mismatch',
      amount: '100001',
    });

    expect(response.status).toBe(400);
    expect(journals).toHaveLength(0);
    expect((await pool.query(
      'SELECT count(*)::int AS count FROM webhook_events WHERE event_id = $1',
      ['evt-amount-mismatch'],
    )).rows[0].count).toBe(1);
  });

  it('menolak status webhook yang berbeda dari status Bank (TM-11/TM-12)', async () => {
    const created = await postTopup(body(), 'status-mismatch-key');
    bankPaymentStatus = 'PENDING';
    const response = await postRawWebhook(created.body.id, {
      eventId: 'evt-status-mismatch',
      status: 'SUCCEEDED',
    });

    expect(response.status).toBe(409);
    expect(journals).toHaveLength(0);
  });

  it('webhook ganda tidak mengkredit wallet dua kali (TM-14)', async () => {
    const created = await postTopup(body(), 'double-webhook-key');
    const first = await postRawWebhook(created.body.id, { eventId: 'evt-double-1' });
    const second = await postRawWebhook(created.body.id, { eventId: 'evt-double-2' });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(journals).toHaveLength(1);
  });

  it('webhook terlambat setelah status final tidak mengubah top-up (TM-15)', async () => {
    const created = await postTopup(body(), 'late-webhook-key');
    await postRawWebhook(created.body.id, { eventId: 'evt-late-final' });
    const late = await postRawWebhook(created.body.id, {
      eventId: 'evt-late-another',
      status: 'FAILED',
      failureReason: 'ACCOUNT_BLOCKED',
    });

    expect(late.status).toBe(200);
    const topup = await getTopup(created.body.id);
    expect(topup.body.status).toBe('SUCCEEDED');
    expect(journals).toHaveLength(1);
  });

  it('rekonsiliasi mengkredit top-up EXPIRED jika Bank ternyata SUCCEEDED (TM-10)', async () => {
    const created = await postTopup(body(), 'expired-reconcile-key');
    await pool.query(
      `UPDATE topups
          SET status = 'EXPIRED', failure_reason = 'EXPIRED', updated_at = now()
        WHERE id = $1`,
      [created.body.id],
    );

    const result = await reconcileTopups(pool, dependencies.bank, dependencies.wallet, new Date());

    expect(result.succeeded).toBe(1);
    expect(journals).toHaveLength(1);
    const topup = await getTopup(created.body.id);
    expect(topup.body.status).toBe('SUCCEEDED');
  });

  it('rekonsiliasi mengakhiri PENDING yang melewati 24 jam saat Bank masih PENDING (TM-10)', async () => {
    const created = await postTopup(body(), 'expired-pending-key');
    await pool.query(
      `UPDATE topups
          SET created_at = now() - interval '24 hours 1 minute',
              updated_at = now() - interval '24 hours 1 minute'
        WHERE id = $1`,
      [created.body.id],
    );
    bankPaymentStatus = 'PENDING';

    const result = await reconcileTopups(pool, dependencies.bank, dependencies.wallet, new Date());

    expect(result.expired).toBe(1);
    const topup = await getTopup(created.body.id);
    expect(topup.body.status).toBe('EXPIRED');
  });
});
