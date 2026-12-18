import { pino, type DestinationStream, type Logger } from 'pino';

export function serializeError(err: unknown): { name?: string; code?: string } {
  const error = err as { name?: unknown; code?: unknown } | null | undefined;
  return {
    name: typeof error?.name === 'string' ? error.name : undefined,
    code: typeof error?.code === 'string' ? error.code : undefined,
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
