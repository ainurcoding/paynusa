import { pino, type DestinationStream, type Logger } from 'pino';

/**
 * Serializer error: hanya nama dan kode. Pesan dan stack sengaja dibuang
 * karena bisa memuat potongan kueri SQL atau data (TM-20).
 */
export function serializeError(err: unknown): { name?: string; code?: string } {
  const e = err as { name?: unknown; code?: unknown } | null | undefined;
  return {
    name: typeof e?.name === 'string' ? e.name : undefined,
    code: typeof e?.code === 'string' ? e.code : undefined,
  };
}

/** Lapisan kedua: jika header ikut masuk ke objek log, nilainya disensor. */
const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
];

export function createLogger(options: { level?: string; destination?: DestinationStream } = {}): Logger {
  return pino(
    {
      level: options.level ?? (process.env.LOG_LEVEL || 'info'),
      redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
      serializers: { err: serializeError },
    },
    options.destination,
  );
}

export const logger = createLogger();