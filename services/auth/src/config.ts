import { createPrivateKey } from 'node:crypto';
import { z } from 'zod';

const schema = z.object({
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8400),
  DATABASE_URL: z.string().url(),
  TEST_DATABASE_URL: z.string().url(),
  AUTH_JWT_PRIVATE_KEY_B64: z.string().min(1).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  AUTH_ENCRYPTION_KEY: z.string().regex(/^[a-fA-F0-9]{64}$/),
  JWT_KEY_ID: z.string().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/),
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
  try {
    const pem = Buffer.from(parsed.data.AUTH_JWT_PRIVATE_KEY_B64, 'base64').toString('utf8');
    if (createPrivateKey(pem).asymmetricKeyType !== 'ed25519') {
      throw new Error('Kunci harus Ed25519');
    }
  } catch {
    throw new Error('Konfigurasi tidak valid: AUTH_JWT_PRIVATE_KEY_B64 harus berisi kunci Ed25519 PKCS8 yang valid');
  }
  return parsed.data;
}
