import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { logger } from './logger.js';
import { migrate } from './migrate.js';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);

try {
  await migrate(pool);
  const app = createApp(pool, config);
  const server = app.listen(config.PORT, config.HOST, () => {
    logger.info({ host: config.HOST, port: config.PORT }, 'transaction service berjalan');
  });

  function shutdown(signal: string): void {
    logger.info({ signal }, 'transaction service berhenti');
    server.close(() => {
      void pool.end().then(() => process.exit(0));
    });
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
} catch (error) {
  logger.error({ error: serializeStartupError(error) }, 'transaction service gagal dimulai');
  await pool.end();
  process.exitCode = 1;
}

function serializeStartupError(error: unknown): { name?: string; code?: string } {
  const value = error as { name?: unknown; code?: unknown } | null;
  return {
    name: typeof value?.name === 'string' ? value.name : undefined,
    code: typeof value?.code === 'string' ? value.code : undefined,
  };
}
