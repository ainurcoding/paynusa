import { generateKeyPairSync } from 'node:crypto';
import {
  importPKCS8,
  importSPKI,
  SignJWT,
} from 'jose';
import type { JWTVerifyGetKey } from 'jose';

type KeyResolver = JWTVerifyGetKey;

interface TokenOptions {
  issuer?: string;
  audience?: string;
  expiresAt?: number;
  tokenUse?: string;
  signingKey?: 'valid' | 'different';
  algorithm?: 'EdDSA' | 'HS256';
}

export async function createTestJwtIssuer() {
  const validPair = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const differentPair = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const publicKey = await importSPKI(validPair.publicKey, 'EdDSA');
  const privateKeys = {
    valid: await importPKCS8(validPair.privateKey, 'EdDSA'),
    different: await importPKCS8(differentPair.privateKey, 'EdDSA'),
  };
  const resolveKey: KeyResolver = async () => publicKey;

  async function issueToken(userId: string, options: TokenOptions = {}): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const algorithm = options.algorithm ?? 'EdDSA';
    const jwt = new SignJWT({
      token_use: options.tokenUse ?? 'access',
    })
      .setProtectedHeader({ alg: algorithm })
      .setSubject(userId)
      .setIssuer(options.issuer ?? 'paynusa-auth')
      .setAudience(options.audience ?? 'paynusa')
      .setIssuedAt(now)
      .setExpirationTime(options.expiresAt ?? now + 900)
      .setJti(`test-${userId}-${now}`);

    if (algorithm === 'HS256') {
      return jwt.sign(new TextEncoder().encode('synthetic-test-signing-key'));
    }
    return jwt.sign(privateKeys[options.signingKey ?? 'valid']);
  }

  function issueUnsignedToken(userId: string): string {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({
      sub: userId,
      iss: 'paynusa-auth',
      aud: 'paynusa',
      iat: now,
      exp: now + 900,
      token_use: 'access',
    })}.`;
  }

  return { resolveKey, issueToken, issueUnsignedToken };
}
