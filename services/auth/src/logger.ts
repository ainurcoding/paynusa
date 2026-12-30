import { pino, type DestinationStream, type Logger } from 'pino';

export function serializeError(error: unknown): { name?: string; code?: string } {
  const value = error as { name?: unknown; code?: unknown } | null | undefined;
  return {
    name: typeof value?.name === 'string' ? value.name : undefined,
    code: typeof value?.code === 'string' ? value.code : undefined,
  };
}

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
