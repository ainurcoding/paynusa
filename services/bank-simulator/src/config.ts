import { z } from 'zod';

const schema = z.object({
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8600),
  DATABASE_URL: z.string().url(),
  TEST_DATABASE_URL: z.string().url(),
  BANK_API_SECRET: z.string().min(32),
  WEBHOOK_SECRET: z.string().min(32),
  PAYNUSA_WEBHOOK_URL: z.string().url(),
  SIMULATOR_WEBHOOK_DELAY_MS: z.coerce.number().int().min(0).max(86_400_000).default(60_000),
  SIMULATOR_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1).max(120_000).default(30_000),
  SIMULATOR_SCENARIOS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Konfigurasi tidak valid: ${detail}`);
  }
  return parsed.data;
}
