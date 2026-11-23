import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { logger } from './logger.js';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const app = createApp(pool);

const server = app.listen(config.PORT, config.HOST, () => {
  logger.info({ host: config.HOST, port: config.PORT }, 'wallet service berjalan');
});

function shutdown(signal: string): void {
  logger.info({ signal }, 'berhenti');
  server.close(() => {
    void pool.end().then(() => process.exit(0));
  });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
