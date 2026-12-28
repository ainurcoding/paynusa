import { createBankClient } from './bank-client.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { reconcileTopups } from './reconcile.js';
import { createWalletClient } from './wallet-client.js';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const bank = createBankClient(config);
const wallet = createWalletClient(config);

try {
  const result = await reconcileTopups(pool, bank, wallet);
  console.log(JSON.stringify(result));
} finally {
  await pool.end();
}
