import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from 'node:crypto';
import type { Config } from './config.js';

const KEY_LENGTH = 64;
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const DUMMY_SALT = Buffer.from('PayNusa synthetic dummy salt', 'utf8');

async function derive(password: string, salt: Buffer, N = SCRYPT_N, r = SCRYPT_R, p = SCRYPT_P): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, KEY_LENGTH, { N, r, p, maxmem: SCRYPT_MAXMEM }, (error, derived) => {
      if (error) reject(error);
      else resolve(derived as Buffer);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await derive(password, salt);
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export async function verifyPassword(password: string, encoded?: string): Promise<boolean> {
  if (!encoded) {
    const derived = await derive(password, DUMMY_SALT);
    timingSafeEqual(derived, randomBytes(KEY_LENGTH));
    return false;
  }

  const [algorithm, n, r, p, saltValue, hashValue, extra] = encoded.split('$');
  if (algorithm !== 'scrypt' || !n || !r || !p || !saltValue || !hashValue || extra !== undefined) {
    throw new Error('Format hash password tidak valid');
  }
  const N = Number(n);
  const blockSize = Number(r);
  const parallelization = Number(p);
  if (!Number.isSafeInteger(N) || N < 2 || N > 32768 || !Number.isSafeInteger(blockSize) || blockSize < 1 || blockSize > 16 ||
      !Number.isSafeInteger(parallelization) || parallelization < 1 || parallelization > 4) {
    throw new Error('Parameter hash password tidak valid');
  }
  const salt = Buffer.from(saltValue, 'base64url');
  const expected = Buffer.from(hashValue, 'base64url');
  if (salt.length < 16 || expected.length !== KEY_LENGTH) throw new Error('Hash password tidak valid');
  const actual = await derive(password, salt, N, blockSize, parallelization);
  return timingSafeEqual(actual, expected);
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function newTotpSecret(): string {
  const bytes = randomBytes(20);
  let bits = 0;
  let value = 0;
  let result = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      result += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) result += BASE32[(value << (5 - bits)) & 31];
  return result;
}

function decodeBase32(value: string): Buffer {
  let bits = 0;
  let current = 0;
  const output: number[] = [];
  for (const character of value.toUpperCase().replace(/=+$/, '')) {
    const digit = BASE32.indexOf(character);
    if (digit < 0) throw new Error('Secret TOTP tidak valid');
    current = (current << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      output.push((current >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

export function totpStep(at = Date.now()): number {
  return Math.floor(at / 30_000);
}

export function totpCode(secret: string, step = totpStep()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', decodeBase32(secret)).update(counter).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary = ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return (binary % 1_000_000).toString().padStart(6, '0');
}

export function verifyTotp(secret: string, code: string, at = Date.now()): number | undefined {
  if (!/^\d{6}$/.test(code)) return undefined;
  const currentStep = totpStep(at);
  const supplied = Buffer.from(code);
  for (const step of [currentStep, currentStep - 1, currentStep + 1]) {
    const expected = Buffer.from(totpCode(secret, step));
    if (timingSafeEqual(supplied, expected)) return step;
  }
  return undefined;
}

export function encryptTotpSecret(secret: string, config: Config): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(config.AUTH_ENCRYPTION_KEY, 'hex'), nonce);
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return `${nonce.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${ciphertext.toString('base64url')}`;
}

export function decryptTotpSecret(encrypted: string, config: Config): string {
  const [nonceValue, tagValue, ciphertextValue, extra] = encrypted.split('.');
  if (!nonceValue || !tagValue || !ciphertextValue || extra !== undefined) throw new Error('Secret TOTP terenkripsi tidak valid');
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(config.AUTH_ENCRYPTION_KEY, 'hex'), Buffer.from(nonceValue, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagValue, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertextValue, 'base64url')), decipher.final()]).toString('utf8');
}
