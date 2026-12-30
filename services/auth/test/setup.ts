import { existsSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { z } from 'zod';
import { createPool } from '../src/db.js';
import { migrate } from '../src/migrate.js';

if (existsSync('.env')) process.loadEnvFile('.env');

if (!process.env.TEST_DATABASE_URL) {
  throw new Error(
    'TEST_DATABASE_URL belum diatur. Isi di services/auth/.env atau environment CI. Gunakan database khusus tes karena tes akan mengosongkan tabel Auth di database tersebut.',
  );
}
const parsedDatabaseUrl = z.string()
  .url()
  .refine((value) => /^postgres(?:ql)?:\/\//i.test(value))
  .safeParse(process.env.TEST_DATABASE_URL);
if (!parsedDatabaseUrl.success) {
  throw new Error('TEST_DATABASE_URL harus berisi URL PostgreSQL yang valid untuk database khusus tes.');
}
const databaseName = new URL(parsedDatabaseUrl.data).pathname.slice(1);
if (!/(^|[_-])test([_-]|$)/i.test(databaseName)) {
  throw new Error(
    'Nama database pada TEST_DATABASE_URL harus menyertakan "test" (misalnya auth_test_db), karena tes akan mengosongkan tabel Auth di database tersebut.',
  );
}
const pair = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.AUTH_JWT_PRIVATE_KEY_B64 = Buffer.from(pair.privateKey).toString('base64');
process.env.AUTH_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('hex');
process.env.JWT_KEY_ID = 'auth-test-key';

export const testPool = createPool(parsedDatabaseUrl.data);

beforeAll(async () => {
  await migrate(testPool);
});

beforeEach(async () => {
  await testPool.query('TRUNCATE auth_events, login_attempts, refresh_tokens, users CASCADE');
});

afterAll(async () => {
  await testPool.end();
});
