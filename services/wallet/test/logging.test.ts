import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/logger.js';

// Nilai tiruan yang jelas palsu, hanya untuk membuktikan tidak bocor.
const TOKEN = 'token-tiruan-uji-123';
const COOKIE = 'sesi-tiruan-uji-456';
const OWNER = 'pemilik-tiruan-uji-789';
const QUERY = 'query-tiruan-uji-321';
const DB_MESSAGE = 'pesan-kueri-tiruan-654';

const lines: string[] = [];
const logger = createLogger({
  level: 'info', // dipaksa, agar tidak ikut LOG_LEVEL=silent di CI
  destination: { write: (chunk: string) => void lines.push(chunk) },
});

// Pool palsu: tidak butuh database.
const fakePool = {
  query: async (sql: string) => {
    if (sql.trim().startsWith('SELECT 1')) {
      throw Object.assign(new Error(DB_MESSAGE), { code: 'ECONNREFUSED' });
    }
    return {
      rows: [{ id: '3f1c2a9e-8b4d-4e7a-9c21-5d6e7f8a9b0c', owner_ref: OWNER, type: 'WALLET_USER', currency: 'IDR', status: 'ACTIVE', balance: '0' }],
      rowCount: 1,
    };
  },
} as unknown as Pool;

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = createApp(fakePool, logger);
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  lines.length = 0;
});

const headers = {
  'content-type': 'application/json',
  authorization: `Bearer ${TOKEN}`,
  cookie: `sid=${COOKIE}`,
};

const logLine = (msg: string) => lines.find((l) => l.includes(`"msg":"${msg}"`));

describe('logging tidak membocorkan data sensitif (TM-20)', () => {
  it('hanya mencatat id, method, url, status, dan waktu respons', async () => {
    const res = await fetch(`${baseUrl}/accounts?token=${QUERY}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ownerRef: OWNER, type: 'WALLET_USER' }),
    });
    expect(res.status).toBe(201);

    await vi.waitFor(() => expect(logLine('request completed')).toBeDefined());
    const entry = JSON.parse(logLine('request completed')!);
    expect(entry.req).toEqual({ id: expect.any(String), method: 'POST', url: '/accounts' });
    expect(entry.res).toEqual({ statusCode: 201 });
    expect(typeof entry.responseTime).toBe('number');

    const output = lines.join('');
    for (const secret of [TOKEN, COOKIE, OWNER, QUERY]) {
      expect(output).not.toContain(secret);
    }
  });

  it('body yang ditolak validasi (400) juga tidak masuk log', async () => {
    const res = await fetch(`${baseUrl}/accounts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ownerRef: OWNER, type: 'TIPE_SALAH' }),
    });
    expect(res.status).toBe(400);

    await vi.waitFor(() => expect(logLine('request completed')).toBeDefined());
    const output = lines.join('');
    expect(output).toContain('"statusCode":400');
    for (const secret of [TOKEN, COOKIE, OWNER]) {
      expect(output).not.toContain(secret);
    }
  });

  it('error tak terduga hanya mencatat nama dan kode, tanpa pesan atau stack', async () => {
    const res = await fetch(`${baseUrl}/ready`, { headers });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'INTERNAL' });

    await vi.waitFor(() => expect(logLine('unhandled')).toBeDefined());
    const entry = JSON.parse(logLine('unhandled')!);
    expect(entry.error).toEqual({ name: 'Error', code: 'ECONNREFUSED' });

    const output = lines.join('');
    expect(output).not.toContain(DB_MESSAGE);
    expect(output).not.toContain('stack');
    expect(output).not.toContain(TOKEN);
    expect(output).not.toContain(COOKIE);
  });

  it('redact menyensor authorization dan cookie jika header ikut masuk ke objek log', () => {
    logger.info({ req: { headers: { authorization: `Bearer ${TOKEN}`, cookie: `sid=${COOKIE}` } } }, 'uji redact');

    const entry = JSON.parse(logLine('uji redact')!);
    expect(entry.req.headers.authorization).toBe('[REDACTED]');
    expect(entry.req.headers.cookie).toBe('[REDACTED]');
    expect(lines.join('')).not.toContain(TOKEN);
    expect(lines.join('')).not.toContain(COOKIE);
  });
});