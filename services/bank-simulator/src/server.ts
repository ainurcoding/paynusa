import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { logger, serializeError } from './logger.js';
import { PaymentRuntime } from './payment-runtime.js';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const runtime = new PaymentRuntime(pool, config);
const app = createApp(pool, config, logger, runtime);

let server: ReturnType<typeof app.listen> | undefined;

function shutdown(signal: string): void {
  logger.info({ signal }, 'bank simulator berhenti');
  runtime.stop();
  const finish = () => {
    void pool.end().then(() => process.exit(0));
  };
  if (server) {
    server.close(finish);
  } else {
    finish();
  }
}

void runtime.recover().then(() => {
  server = app.listen(config.PORT, config.HOST, () => {
    logger.info({ host: config.HOST, port: config.PORT }, 'bank simulator berjalan');
  });
}).catch((error: unknown) => {
  logger.error({ error: serializeError(error) }, 'pemulihan pekerjaan bank gagal');
  void pool.end().then(() => {
    process.exitCode = 1;
  });
});

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
