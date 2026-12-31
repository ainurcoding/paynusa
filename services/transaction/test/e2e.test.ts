import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp as createBankApp } from '../../bank-simulator/src/app.js';
import { migrate as migrateBank } from '../../bank-simulator/src/migrate.js';
import { createPool as createBankPool } from '../../bank-simulator/src/db.js';
import { PaymentRuntime } from '../../bank-simulator/src/payment-runtime.js';
import type { Config as BankConfig } from '../../bank-simulator/src/config.js';
import { createApp as createTransactionApp } from '../src/app.js';
import { migrate as migrateTransaction } from '../src/migrate.js';
import { createPool as createTransactionPool } from '../src/db.js';
import type { Config as TransactionConfig } from '../src/config.js';
import { reconcileTopups } from '../src/reconcile.js';
import { createBankClient, type BankPayment } from '../src/bank-client.js';
import { createWalletClient } from '../src/wallet-client.js';
import { createApp as createWalletApp } from '../../wallet/src/app.js';
import { migrate as migrateWallet } from '../../wallet/src/migrate.js';
import { createPool as createWalletPool } from '../../wallet/src/db.js';
import { createAccount, reconcile as reconcileWallet } from '../../wallet/src/ledger.js';
import { createLogger } from '../src/logger.js';
import { createTestJwtIssuer } from './jwt-helper.js';

interface TestDatabase {
  name: string;
  url: string;
  pool: pg.Pool;
}

function replaceDatabaseUrl(connectionUrl: string, databaseName: string): string {
  const url = new URL(connectionUrl);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

async function createDatabase(connectionUrl: string, name: string): Promise<TestDatabase> {
  const maintenanceUrl = replaceDatabaseUrl(connectionUrl, 'postgres');
  const maintenance = new pg.Pool({ connectionString: maintenanceUrl });
  await maintenance.query(`CREATE DATABASE "${name}"`);
  await maintenance.end();
  const url = replaceDatabaseUrl(connectionUrl, name);
  return { name, url, pool: new pg.Pool({ connectionString: url }) };
}

async function dropDatabase(connectionUrl: string, database: TestDatabase): Promise<void> {
  await database.pool.end();
  const maintenanceUrl = replaceDatabaseUrl(connectionUrl, 'postgres');
  const maintenance = new pg.Pool({ connectionString: maintenanceUrl });
  await maintenance.query(`DROP DATABASE IF EXISTS "${database.name}" WITH (FORCE)`);
  await maintenance.end();
}

async function startServer(app: ReturnType<typeof createBankApp>): Promise<{ server: Server; url: string }> {
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Server tidak memiliki port');
  return { server, url: `http://127.0.0.1:${address.port}` };
}

async function stopServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function waitForTopup(
  transactionUrl: string,
  topupId: string,
  accessToken: string,
  acceptedStatuses: string[],
): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await fetch(`${transactionUrl}/v1/topups/${topupId}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (response.ok) {
      const body = await response.json() as Record<string, unknown>;
      if (acceptedStatuses.includes(String(body.status))) return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Top-up ${topupId} tidak mencapai status yang diharapkan`);
}

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error('TEST_DATABASE_URL belum diisi');

const suffix = randomUUID().replaceAll('-', '').slice(0, 8);
const bankDatabaseName = `bank_e2e_${suffix}`;
const walletDatabaseName = `wallet_e2e_${suffix}`;
const transactionDatabaseName = `transaction_e2e_${suffix}`;

let bankDatabase: TestDatabase;
let walletDatabase: TestDatabase;
let transactionDatabase: TestDatabase;
let bankServer: Server;
let walletServer: Server;
let transactionServer: Server;
let transactionUrl: string;
let bankUrl: string;
let walletUrl: string;
let bankRuntime: PaymentRuntime;
let suppressWebhookDelivery = false;

const bankApiSecret = randomBytes(32).toString('hex');
const webhookSecret = randomBytes(32).toString('hex');
const logger = createLogger({ level: 'silent' });
const userId = 'e2e-synthetic-user';
const testJwt = await createTestJwtIssuer();
let accessToken: string;

beforeAll(async () => {
  bankDatabase = await createDatabase(testDatabaseUrl, bankDatabaseName);
  walletDatabase = await createDatabase(testDatabaseUrl, walletDatabaseName);
  transactionDatabase = await createDatabase(testDatabaseUrl, transactionDatabaseName);

  await migrateWallet(walletDatabase.pool);
  await migrateTransaction(transactionDatabase.pool);
  await migrateBank(bankDatabase.pool);

  await createAccount(walletDatabase.pool, {
    ownerRef: userId,
    type: 'WALLET_USER',
  });

  const walletApp = createWalletApp(walletDatabase.pool, logger);
  const walletStarted = await startServer(walletApp);
  walletServer = walletStarted.server;
  walletUrl = walletStarted.url;

  let bankBaseUrl = '';
  const mutableBankApi = {
    createPayment: async (input: {
      reference: string;
      source_account: string;
      amount: string;
      currency: 'IDR';
    }) => createBankClient({
      BANK_BASE_URL: bankBaseUrl,
      BANK_API_SECRET: bankApiSecret,
    } as never).createPayment(input),
    getPayment: async (paymentId: string): Promise<BankPayment> =>
      createBankClient({
        BANK_BASE_URL: bankBaseUrl,
        BANK_API_SECRET: bankApiSecret,
      } as never).getPayment(paymentId),
  };
  const walletClient = createWalletClient({ WALLET_BASE_URL: walletUrl } as never);
  accessToken = await testJwt.issueToken(userId);
  const transactionConfig: TransactionConfig = {
    HOST: '127.0.0.1',
    PORT: 8700,
    DATABASE_URL: transactionDatabase.url,
    TEST_DATABASE_URL: transactionDatabase.url,
    BANK_BASE_URL: 'http://127.0.0.1:1',
    BANK_API_SECRET: bankApiSecret,
    WEBHOOK_SECRET: webhookSecret,
    WALLET_BASE_URL: walletUrl,
    AUTH_JWKS_URL: 'http://127.0.0.1:8400/.well-known/jwks.json',
    JWT_ISSUER: 'paynusa-auth',
    JWT_AUDIENCE: 'paynusa',
  };
  const transactionApp = createTransactionApp(
    transactionDatabase.pool,
    transactionConfig,
    logger,
    { bank: mutableBankApi, wallet: walletClient },
    testJwt.resolveKey,
  );
  const transactionStarted = await startServer(transactionApp);
  transactionServer = transactionStarted.server;
  transactionUrl = transactionStarted.url;

  const bankConfig: BankConfig = {
    HOST: '127.0.0.1',
    PORT: 8600,
    DATABASE_URL: bankDatabase.url,
    TEST_DATABASE_URL: bankDatabase.url,
    BANK_API_SECRET: bankApiSecret,
    WEBHOOK_SECRET: webhookSecret,
    PAYNUSA_WEBHOOK_URL: `${transactionUrl}/webhooks/bank`,
    SIMULATOR_WEBHOOK_DELAY_MS: 50,
    SIMULATOR_REQUEST_TIMEOUT_MS: 100,
    SIMULATOR_SCENARIOS: true,
  };
  bankRuntime = new PaymentRuntime(
    bankDatabase.pool,
    bankConfig,
    undefined,
    async (url, init) => {
      if (suppressWebhookDelivery) return { status: 503 };
      return fetch(url, init);
    },
  );
  const bankApp = createBankApp(bankDatabase.pool, bankConfig, logger, bankRuntime);
  const bankStarted = await startServer(bankApp);
  bankServer = bankStarted.server;
  bankUrl = bankStarted.url;
  bankBaseUrl = bankUrl;
}, 60_000);

afterAll(async () => {
  bankRuntime?.stop();
  if (bankServer) await stopServer(bankServer);
  if (transactionServer) await stopServer(transactionServer);
  if (walletServer) await stopServer(walletServer);
  if (bankDatabase) await dropDatabase(testDatabaseUrl, bankDatabase);
  if (walletDatabase) await dropDatabase(testDatabaseUrl, walletDatabase);
  if (transactionDatabase) await dropDatabase(testDatabaseUrl, transactionDatabase);
});

describe('E2E Bank 0001-0009, Transaction, dan Wallet', () => {
  it('menjalankan sembilan skenario dan memverifikasi saldo serta reconcile', async () => {
    const results: Array<{ suffix: string; status: string; reconcile: string }> = [];

    for (const suffix of ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009']) {
      suppressWebhookDelivery = suffix === '0009';
      const idempotencyKey = `e2e-${suffix}-${randomUUID()}`;
      const response = await fetch(`${transactionUrl}/v1/topups`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          amount: 100000,
          sourceAccountNumber: `100000${suffix}`,
        }),
      });
      expect(response.status).toBe(202);
      const accepted = await response.json() as Record<string, unknown>;
      const topupId = String(accepted.id);

      const postStatus = suffix === '0002' || suffix === '0003'
        ? 'FAILED'
        : suffix === '0006' || suffix === '0007' || suffix === '0008' || suffix === '0009'
          ? 'PENDING'
          : 'SUCCEEDED';
      const topup = await waitForTopup(
        transactionUrl,
        topupId,
        accessToken,
        suffix === '0002' || suffix === '0003'
          ? ['FAILED']
          : suffix === '0006' || suffix === '0007' || suffix === '0008' || suffix === '0009'
            ? ['PENDING', 'SUCCEEDED']
            : ['SUCCEEDED'],
      );

      if (['0006', '0007', '0008', '0009'].includes(suffix)) {
        for (let attempt = 0; attempt < 100; attempt += 1) {
            try {
              const bankTopup = await fetch(`${transactionUrl}/v1/topups/${topupId}`, {
                headers: { Authorization: `Bearer ${accessToken}` },
              });
              const bankTopupBody = await bankTopup.json() as Record<string, unknown>;
              const paymentId = String(bankTopupBody.bankPaymentId ?? '');
              if (paymentId) {
                const payment = await createBankClient({
                  BANK_BASE_URL: bankUrl,
                  BANK_API_SECRET: bankApiSecret,
                } as never).getPayment(paymentId);
                if (payment.status === 'SUCCEEDED') break;
              }
            } catch {
              // Bank masih memproses pembayaran.
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }

      const reconcile = await reconcileTopups(
        transactionDatabase.pool,
        createBankClient({
          BANK_BASE_URL: bankUrl,
          BANK_API_SECRET: bankApiSecret,
        } as never),
        createWalletClient({ WALLET_BASE_URL: walletUrl } as never),
      );
      suppressWebhookDelivery = false;
      const reconciled = await fetch(`${transactionUrl}/v1/topups/${topupId}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const finalTopup = await reconciled.json() as Record<string, unknown>;

      results.push({
        suffix,
        status: String(finalTopup.status),
        reconcile: reconcile.succeeded ? 'SUCCEEDED' : reconcile.failed ? 'FAILED' : reconcile.expired ? 'EXPIRED' : 'PENDING',
      });
    }

    expect(results).toEqual([
      { suffix: '0001', status: 'SUCCEEDED', reconcile: 'PENDING' },
      { suffix: '0002', status: 'FAILED', reconcile: 'PENDING' },
      { suffix: '0003', status: 'FAILED', reconcile: 'PENDING' },
      { suffix: '0004', status: 'SUCCEEDED', reconcile: 'PENDING' },
      { suffix: '0005', status: 'SUCCEEDED', reconcile: 'PENDING' },
      { suffix: '0006', status: 'SUCCEEDED', reconcile: 'SUCCEEDED' },
      { suffix: '0007', status: 'SUCCEEDED', reconcile: 'SUCCEEDED' },
      { suffix: '0008', status: 'SUCCEEDED', reconcile: 'SUCCEEDED' },
      { suffix: '0009', status: 'SUCCEEDED', reconcile: 'SUCCEEDED' },
    ]);

    const bankBalances = await bankDatabase.pool.query<{ account_number: string; balance: string }>(
      `SELECT account_number, balance::text AS balance
         FROM accounts
        WHERE account_number LIKE '100000%'
           OR account_number = 'PAYNUSA-CLEARING'
        ORDER BY account_number`,
    );
    expect(bankBalances.rows).toEqual([
      { account_number: '1000000001', balance: '900000' },
      { account_number: '1000000002', balance: '1000000' },
      { account_number: '1000000003', balance: '1000000' },
      { account_number: '1000000004', balance: '900000' },
      { account_number: '1000000005', balance: '900000' },
      { account_number: '1000000006', balance: '900000' },
      { account_number: '1000000007', balance: '900000' },
      { account_number: '1000000008', balance: '900000' },
      { account_number: '1000000009', balance: '900000' },
      { account_number: 'PAYNUSA-CLEARING', balance: '700000' },
    ]);

    const walletUser = await fetch(`${walletUrl}/accounts?ownerRef=${encodeURIComponent(userId)}&type=WALLET_USER`);
    const walletUserAccounts = await walletUser.json() as Array<{ balance: string }>;
    expect(walletUserAccounts[0].balance).toBe('700000');
    expect(await reconcileWallet(walletDatabase.pool)).toEqual([]);
  }, 60_000);
});
