import { z } from 'zod';

const schema = z.object({
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8700),
  DATABASE_URL: z.string().url(),
  TEST_DATABASE_URL: z.string().url(),
  BANK_BASE_URL: z.string().url(),
  BANK_API_SECRET: z.string().min(32),
  WEBHOOK_SECRET: z.string().min(32),
  WALLET_BASE_URL: z.string().url(),
  AUTH_JWKS_URL: z.string().url(),
  JWT_ISSUER: z.string().min(1).default('paynusa-auth'),
  JWT_AUDIENCE: z.string().min(1).default('paynusa'),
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
