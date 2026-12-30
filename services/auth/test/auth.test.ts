import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import express from 'express';
import request from 'supertest';
import { importJWK, jwtVerify, SignJWT } from 'jose';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { decryptTotpSecret, totpCode, totpStep } from '../src/crypto.js';
import { createLogger } from '../src/logger.js';
import { migrate } from '../src/migrate.js';
import { jwks } from '../src/tokens.js';
import { testPool } from './setup.js';

const config = loadConfig();
const password = 'Synthetic-Passphrase-123!';
let app: express.Express;

beforeEach(() => {
  app = createApp(testPool, config);
});

async function register(email = 'user@example.test') {
  const response = await request(app).post('/v1/auth/register').send({ email, password });
  expect(response.status).toBe(201);
  return response.body as { id: string; email: string };
}

async function login(email = 'user@example.test', pass = password) {
  return request(app).post('/v1/auth/login').send({ email, password: pass });
}

describe('Auth Service', () => {
  it('can rerun migrations without duplicate schema changes', async () => {
    expect(await migrate(testPool)).toEqual([]);
  });

  it('matches the RFC 6238 SHA-1 test vector', () => {
    expect(totpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1)).toBe('287082');
  });

  it('registers a normalized email and rejects duplicate or weak-password requests', async () => {
    const created = await request(app).post('/v1/auth/register')
      .send({ email: 'User@Example.Test', password });
    expect(created.status).toBe(201);
    expect(created.body.email).toBe('user@example.test');
    expect((await request(app).post('/v1/auth/register').send({ email: 'user@example.test', password })).status).toBe(409);
    const weak = await request(app).post('/v1/auth/register').send({ email: 'next@example.test', password: 'short' });
    expect(weak.status).toBe(400);
    expect(weak.body.error.code).toBe('VALIDATION_ERROR');
    expect(weak.body.error.message).toBe('Password terlalu pendek; panjangnya harus 12-128 karakter.');
    const extra = await request(app).post('/v1/auth/register').send({ email: 'extra@example.test', password, role: 'admin' });
    expect(extra.status).toBe(400);
  });

  it('uses the same credential failure response for missing email and wrong password', async () => {
    await register();
    const wrongPassword = await login('user@example.test', 'incorrect-password');
    const missingEmail = await login('missing@example.test');
    expect(wrongPassword.status).toBe(401);
    expect(missingEmail.status).toBe(401);
    expect(wrongPassword.body).toEqual(missingEmail.body);
    expect(wrongPassword.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('persists rate limits and provides Retry-After after five failed attempts', async () => {
    await register();
    for (let attempt = 0; attempt < 5; attempt++) await login('user@example.test', 'wrong-password');
    const limited = await login('user@example.test', 'wrong-password');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.body.error.code).toBe('TOO_MANY_ATTEMPTS');
  });

  it('supports MFA enrollment, two-step login, replay prevention, and token type separation', async () => {
    await register();
    const session = (await login()).body;
    const enrollment = await request(app).post('/v1/auth/mfa/enroll')
      .set('Authorization', `Bearer ${session.accessToken}`);
    expect(enrollment.status).toBe(200);
    const secret = enrollment.body.secret as string;
    const stored = await testPool.query<{ mfa_secret_enc: string }>(
      'SELECT mfa_secret_enc FROM users WHERE email = $1', ['user@example.test'],
    );
    expect(stored.rows[0]!.mfa_secret_enc).not.toContain(secret);
    expect(decryptTotpSecret(stored.rows[0]!.mfa_secret_enc, config)).toBe(secret);

    const enabled = await request(app).post('/v1/auth/mfa/verify-enrollment')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({ code: totpCode(secret) });
    expect(enabled.status).toBe(204);
    expect((await request(app).post('/v1/auth/mfa/enroll')
      .set('Authorization', `Bearer ${session.accessToken}`)).status).toBe(409);

    const challenge = await login();
    expect(challenge.body.mfaRequired).toBe(true);
    expect((await request(app).post('/v1/auth/mfa/enroll')
      .set('Authorization', `Bearer ${challenge.body.mfaToken}`)).status).toBe(401);

    const code = totpCode(secret, totpStep() + 1);
    const completed = await request(app).post('/v1/auth/login/mfa')
      .send({ mfaToken: challenge.body.mfaToken, code });
    expect(completed.status).toBe(200);
    expect(completed.body.accessToken).toBeTruthy();

    const replay = await request(app).post('/v1/auth/login/mfa')
      .send({ mfaToken: challenge.body.mfaToken, code });
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('INVALID_MFA');
    const accessAsMfa = await request(app).post('/v1/auth/login/mfa')
      .send({ mfaToken: completed.body.accessToken, code });
    expect(accessAsMfa.status).toBe(401);
    const invalidCode = await request(app).post('/v1/auth/login/mfa')
      .send({ mfaToken: (await login()).body.mfaToken, code: totpCode(secret, totpStep() - 3) });
    expect(invalidCode.status).toBe(401);
  });

  it('rate limits repeated invalid MFA codes', async () => {
    await register();
    const session = (await login()).body;
    const enrollment = (await request(app).post('/v1/auth/mfa/enroll')
      .set('Authorization', `Bearer ${session.accessToken}`)).body;
    await request(app).post('/v1/auth/mfa/verify-enrollment')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({ code: totpCode(enrollment.secret) }).expect(204);
    const challenge = (await login()).body;
    const validCodes = new Set([-1, 0, 1].map((offset) => totpCode(enrollment.secret, totpStep() + offset)));
    let invalidValue = 0;
    while (validCodes.has(String(invalidValue).padStart(6, '0'))) invalidValue++;
    const invalidCode = String(invalidValue).padStart(6, '0');
    for (let attempt = 0; attempt < 5; attempt++) {
      await request(app).post('/v1/auth/login/mfa')
        .send({ mfaToken: challenge.mfaToken, code: invalidCode }).expect(401);
    }
    const limited = await request(app).post('/v1/auth/login/mfa')
      .send({ mfaToken: challenge.mfaToken, code: invalidCode });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('rotates refresh tokens and revokes their full family on reuse', async () => {
    await register();
    const initial = (await login()).body;
    const rotated = await request(app).post('/v1/auth/refresh').send({ refreshToken: initial.refreshToken });
    expect(rotated.status).toBe(200);
    expect(rotated.body.refreshToken).not.toBe(initial.refreshToken);
    expect((await request(app).post('/v1/auth/refresh').send({ refreshToken: initial.refreshToken })).status).toBe(401);
    const revokedFamily = await request(app).post('/v1/auth/refresh').send({ refreshToken: rotated.body.refreshToken });
    expect(revokedFamily.status).toBe(401);
  });

  it('logs out idempotently and invalidates the refresh family', async () => {
    await register();
    const session = (await login()).body;
    expect((await request(app).post('/v1/auth/logout').send({ refreshToken: session.refreshToken })).status).toBe(204);
    expect((await request(app).post('/v1/auth/logout').send({ refreshToken: session.refreshToken })).status).toBe(204);
    expect((await request(app).post('/v1/auth/refresh').send({ refreshToken: session.refreshToken })).status).toBe(401);
  });

  it('rejects unsupported JWT algorithms and serves a verifiable public JWKS', async () => {
    await register();
    const session = (await login()).body;
    const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url') + '.' +
      Buffer.from(JSON.stringify({ sub: 'synthetic-user', token_use: 'access' })).toString('base64url') + '.';
    const rejectedNone = await request(app).post('/v1/auth/mfa/enroll').set('Authorization', `Bearer ${none}`);
    expect(rejectedNone.status).toBe(401);

    const hsToken = await new SignJWT({ token_use: 'access' })
      .setProtectedHeader({ alg: 'HS256' }).setSubject('synthetic-user')
      .setIssuer('paynusa-auth').setAudience('paynusa').setExpirationTime('1m')
      .sign(new TextEncoder().encode('synthetic-test-secret'));
    expect((await request(app).post('/v1/auth/mfa/enroll').set('Authorization', `Bearer ${hsToken}`)).status).toBe(401);

    const response = await request(app).get('/.well-known/jwks.json');
    expect(response.status).toBe(200);
    const publicKey = await importJWK(response.body.keys[0], 'EdDSA');
    const verified = await jwtVerify(session.accessToken, publicKey, {
      algorithms: ['EdDSA'], issuer: 'paynusa-auth', audience: 'paynusa',
    });
    expect(verified.payload.token_use).toBe('access');
  });

  it('does not log request passwords or token material', async () => {
    const output = new PassThrough();
    let captured = '';
    output.on('data', (chunk) => { captured += chunk.toString(); });
    app = createApp(testPool, config, createLogger({ level: 'info', destination: output }));
    await register();
    const session = (await login()).body;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(captured).not.toContain(password);
    expect(captured).not.toContain(session.accessToken);
    expect(captured).not.toContain(session.refreshToken);
    expect(captured).not.toContain(createHash('sha256').update(session.refreshToken).digest('hex'));
  });

  it('returns health and readiness status', async () => {
    expect((await request(app).get('/health')).body.status).toBe('ok');
    expect((await request(app).get('/ready')).body.status).toBe('ready');
    expect((await jwks(config)).keys).toHaveLength(1);
  });
});
