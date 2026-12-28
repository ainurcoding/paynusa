import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createPool } from '../src/db.js';
import { type Account, createAccount, getAccount, postJournal } from '../src/ledger.js';
import { migrate } from '../src/migrate.js';
import { createLogger } from '../src/logger.js';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL belum diisi (lihat .env.example)');

const pool = createPool(url);
let clearing: Account;
let user: Account;

const silentLog = createLogger({ level: 'silent' });
const app = () => createApp(pool, silentLog);

function expectNoLeak(body: unknown) {
  const text = JSON.stringify(body);
  expect(text).not.toMatch(/stack/i);
  expect(text).not.toMatch(/SELECT|INSERT|UPDATE|syntax error|postgres/i);
}

function topUpBody(clearingId: string, walletId: string, amount: string, idempotencyKey: string) {
  return {
    idempotencyKey,
    transactionRef: 'trx-api-test',
    kind: 'TOPUP' as const,
    lines: [
      { accountId: clearingId, direction: 'DEBIT' as const, amount },
      { accountId: walletId, direction: 'CREDIT' as const, amount },
    ],
  };
}

async function fundViaLedger(walletId: string, amount: bigint) {
  await postJournal(pool, {
    idempotencyKey: `fund-${randomUUID()}`,
    transactionRef: 'fund',
    kind: 'TOPUP',
    lines: [
      { accountId: clearing.id, direction: 'DEBIT', amount },
      { accountId: walletId, direction: 'CREDIT', amount },
    ],
  });
}

const balanceOf = async (id: string) => (await getAccount(pool, id))!.balance;

beforeAll(async () => {
  await migrate(pool);
});

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  await pool.query('TRUNCATE ledger_lines, journal_entries, accounts RESTART IDENTITY CASCADE');
  clearing = await createAccount(pool, { ownerRef: 'bank-nusantara', type: 'TOPUP_CLEARING' });
  user = await createAccount(pool, { ownerRef: 'user-api', type: 'WALLET_USER' });
});

describe('keamanan API (TM-02, TM-05)', () => {
  it('mencari akun berdasarkan ownerRef dan type', async () => {
    const response = await request(app())
      .get('/accounts')
      .query({ ownerRef: 'user-api', type: 'WALLET_USER' });

    expect(response.status).toBe(200);
    expect(response.body).toHaveLength(1);
    expect(response.body[0]).toMatchObject({
      id: user.id,
      ownerRef: 'user-api',
      type: 'WALLET_USER',
      balance: '0',
    });
  });

  it('menolak filter akun yang tidak valid', async () => {
    const missingFilter = await request(app()).get('/accounts?ownerRef=user-api');
    expect(missingFilter.status).toBe(400);
    expect(missingFilter.body.error).toBe('VALIDATION');

    const invalidType = await request(app())
      .get('/accounts')
      .query({ ownerRef: 'user-api', type: 'INVALID' });
    expect(invalidType.status).toBe(400);
    expect(invalidType.body.error).toBe('VALIDATION');
  });

  it('menolak nominal bukan string angka, nol, negatif, atau lebih dari 15 digit (400)', async () => {
    const base = topUpBody(clearing.id, user.id, '100', 'valid-key-01');
    const cases = [
      { label: 'number', lines: [{ ...base.lines[0], amount: 100 as unknown as string }, base.lines[1]] },
      { label: 'zero', lines: [base.lines[0], { ...base.lines[1], amount: '0' }] },
      { label: 'negative', lines: [base.lines[0], { ...base.lines[1], amount: '-1' }] },
      { label: 'too long', lines: [base.lines[0], { ...base.lines[1], amount: '1000000000000000' }] },
    ];

    for (const c of cases) {
      const res = await request(app())
        .post('/journals')
        .send({ ...base, idempotencyKey: `nominal-${c.label}-x`, lines: c.lines });
      expect(res.status, c.label).toBe(400);
      expect(res.body.error, c.label).toBe('VALIDATION');
      expectNoLeak(res.body);
    }
  });

  it('menolak uuid tidak valid (400)', async () => {
    const resGet = await request(app()).get('/accounts/bukan-uuid');
    expect(resGet.status).toBe(400);
    expect(resGet.body.error).toBe('VALIDATION');
    expectNoLeak(resGet.body);

    const resPost = await request(app())
      .post('/journals')
      .send(topUpBody(clearing.id, 'bukan-uuid', '100', 'uuid-invalid-x'));
    expect(resPost.status).toBe(400);
    expect(resPost.body.error).toBe('VALIDATION');
    expectNoLeak(resPost.body);
  });

  it('menolak body lebih dari 16 kb (413)', async () => {
    const pad = 'x'.repeat(17_000);
    const res = await request(app())
      .post('/accounts')
      .set('Content-Type', 'application/json')
      .send(`{"ownerRef":"${pad}","type":"WALLET_USER"}`);
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: 'BAD_REQUEST' });
    expectNoLeak(res.body);
  });

  it('menolak JSON rusak dengan 400 tanpa detail internal', async () => {
    const res = await request(app())
      .post('/journals')
      .set('Content-Type', 'application/json')
      .send('{ rusak');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'BAD_REQUEST' });
    expect(res.body).not.toHaveProperty('details');
    expectNoLeak(res.body);
  });

  it('menolak lines kurang dari 2 atau lebih dari 20 (400)', async () => {
    const base = topUpBody(clearing.id, user.id, '1', 'lines-test-key');

    const oneLine = await request(app())
      .post('/journals')
      .send({ ...base, idempotencyKey: 'lines-one-xx', lines: [base.lines[0]] });
    expect(oneLine.status).toBe(400);
    expect(oneLine.body.error).toBe('VALIDATION');
    expectNoLeak(oneLine.body);

    const tooMany = Array.from({ length: 21 }, () => ({
      accountId: user.id,
      direction: 'DEBIT' as const,
      amount: '1',
    }));
    const many = await request(app())
      .post('/journals')
      .send({ ...base, idempotencyKey: 'lines-many-xx', lines: tooMany });
    expect(many.status).toBe(400);
    expect(many.body.error).toBe('VALIDATION');
    expectNoLeak(many.body);
  });

  it('POST /journals dua kali dengan idempotency key sama: 201 lalu 200, saldo sekali', async () => {
    const body = topUpBody(clearing.id, user.id, '50000', 'idem-http-12345678');
    const first = await request(app()).post('/journals').send(body);
    expect(first.status).toBe(201);
    expect(first.body.replayed).toBe(false);

    const second = await request(app()).post('/journals').send(body);
    expect(second.status).toBe(200);
    expect(second.body.replayed).toBe(true);
    expect(second.body.id).toBe(first.body.id);

    expect(await balanceOf(user.id)).toBe(50_000n);
  });

  it('respons error bisnis tidak memuat stack trace atau pesan SQL', async () => {
    const broke = await createAccount(pool, { ownerRef: 'user-broke', type: 'WALLET_USER' });
    const rich = await createAccount(pool, { ownerRef: 'user-rich', type: 'WALLET_USER' });
    await fundViaLedger(broke.id, 10n);

    const res = await request(app())
      .post('/journals')
      .send({
        idempotencyKey: 'insufficient-xx',
        transactionRef: 'trx-api-test',
        kind: 'TRANSFER',
        lines: [
          { accountId: broke.id, direction: 'DEBIT', amount: '99999' },
          { accountId: rich.id, direction: 'CREDIT', amount: '99999' },
        ],
      });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('INSUFFICIENT_FUNDS');
    expectNoLeak(res.body);
  });
});