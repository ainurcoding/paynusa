import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import {
  exportJWK,
  importPKCS8,
  importSPKI,
  SignJWT,
  jwtVerify,
  type JWTPayload,
} from 'jose';
import type { Config } from './config.js';

export type TokenKind = 'access' | 'mfa';
async function loadKeys(config: Config) {
  const pem = Buffer.from(config.AUTH_JWT_PRIVATE_KEY_B64, 'base64').toString('utf8');
  const privateKey = createPrivateKey(pem);
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Kunci JWT harus Ed25519');
  const publicPem = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
  const privateJoseKey = await importPKCS8(pem, 'EdDSA');
  const publicKey = await importSPKI(publicPem, 'EdDSA');
  const exported = await exportJWK(publicKey);
  return {
    privateKey: privateJoseKey,
    publicKey,
    jwk: { ...exported, kid: config.JWT_KEY_ID, alg: 'EdDSA', use: 'sig' },
  };
}
let cached: ReturnType<typeof loadKeys> | undefined;

async function getKeys(config: Config) {
  if (!cached) {
    cached = loadKeys(config);
  }
  return cached;
}

export async function signToken(
  config: Config,
  subject: string,
  kind: TokenKind,
  lifetimeSeconds: number,
  extraClaims: JWTPayload = {},
): Promise<string> {
  const { privateKey } = await getKeys(config);
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ ...extraClaims, token_use: kind })
    .setProtectedHeader({ alg: 'EdDSA', kid: config.JWT_KEY_ID, typ: 'JWT' })
    .setSubject(subject)
    .setIssuer('paynusa-auth')
    .setAudience('paynusa')
    .setIssuedAt(now)
    .setExpirationTime(now + lifetimeSeconds)
    .setJti(randomUUID())
    .sign(privateKey);
}

export async function verifyToken(config: Config, token: string): Promise<JWTPayload> {
  const { publicKey } = await getKeys(config);
  const verified = await jwtVerify(token, publicKey, {
    algorithms: ['EdDSA'],
    issuer: 'paynusa-auth',
    audience: 'paynusa',
  });
  return verified.payload;
}

export async function jwks(config: Config): Promise<{ keys: Record<string, unknown>[] }> {
  const { jwk } = await getKeys(config);
  return { keys: [jwk] };
}
