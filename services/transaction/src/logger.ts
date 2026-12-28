import { pino, type DestinationStream, type Logger } from 'pino';

export function serializeError(error: unknown): { name?: string; code?: string } {
  const value = error as { name?: unknown; code?: unknown } | null | undefined;
  return {
    name: typeof value?.name === 'string' ? value.name : undefined,
    code: typeof value?.code === 'string' ? value.code : undefined,
  };
}

export function createLogger(options: { level?: string; destination?: DestinationStream } = {}): Logger {
  return pino(
    {
      level: options.level ?? (process.env.LOG_LEVEL || 'info'),
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.headers["x-user-id"]',
          'req.headers["idempotency-key"]',
          'res.headers["set-cookie"]',
        ],
        censor: '[REDACTED]',
      },
      serializers: { err: serializeError },
    },
    options.destination,
  );
}

export const logger = createLogger();
