import { createHmac } from 'node:crypto';
import { z } from 'zod';
import type { Config } from './config.js';

const paymentAcceptedSchema = z.object({
  payment_id: z.string().min(1),
  reference: z.string().uuid(),
  status: z.enum(['PENDING', 'SUCCEEDED', 'FAILED']),
  created_at: z.string().datetime({ offset: true }),
});

const bankPaymentSchema = z.object({
  payment_id: z.string().min(1),
  reference: z.string().uuid(),
  source_account: z.string(),
  amount: z.string().regex(/^[1-9][0-9]*$/),
  currency: z.literal('IDR'),
  status: z.enum(['PENDING', 'SUCCEEDED', 'FAILED']),
  failure_reason: z.string().nullable(),
  updated_at: z.string().datetime({ offset: true }),
});

export type BankPayment = z.infer<typeof bankPaymentSchema>;

export class BankClientError extends Error {
  constructor(
    readonly status?: number,
    readonly code?: string,
  ) {
    super('Bank Simulator tidak dapat diproses');
    this.name = 'BankClientError';
  }
}

function signature(secret: string, timestamp: string, method: string, path: string, body: string): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${method}.${path}.${body}`, 'utf8')
    .digest('hex');
}

export class BankClient {
  constructor(
    private readonly baseUrl: string,
    private readonly secret: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async createPayment(input: {
    reference: string;
    source_account: string;
    amount: string;
    currency: 'IDR';
  }): Promise<{ paymentId: string }> {
    const path = '/v1/payments';
    const body = JSON.stringify(input);
    const response = await this.request('POST', path, body);
    if (!response.ok) throw new BankClientError(response.status);
    const parsed = paymentAcceptedSchema.safeParse(await this.readJson(response));
    if (!parsed.success || parsed.data.reference !== input.reference) {
      throw new BankClientError(undefined, 'INVALID_RESPONSE');
    }
    return { paymentId: parsed.data.payment_id };
  }

  async getPayment(paymentId: string): Promise<BankPayment> {
    const path = `/v1/payments/${encodeURIComponent(paymentId)}`;
    const response = await this.request('GET', path, '');
    if (!response.ok) throw new BankClientError(response.status);
    const parsed = bankPaymentSchema.safeParse(await this.readJson(response));
    if (!parsed.success) throw new BankClientError(undefined, 'INVALID_RESPONSE');
    return parsed.data;
  }

  async getPaymentByReference(reference: string): Promise<BankPayment> {
    const path = `/v1/payments?reference=${encodeURIComponent(reference)}`;
    const response = await this.request('GET', path, '');
    if (!response.ok) throw new BankClientError(response.status);
    const parsed = bankPaymentSchema.safeParse(await this.readJson(response));
    if (!parsed.success) throw new BankClientError(undefined, 'INVALID_RESPONSE');
    return parsed.data;
  }

  private async request(method: 'GET' | 'POST', path: string, body: string): Promise<Response> {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const digest = signature(this.secret, timestamp, method, path, body);
    try {
      return await this.fetcher(new URL(path, this.baseUrl), {
        method,
        headers: {
          'X-Timestamp': timestamp,
          'X-Signature': `v1=${digest}`,
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(method === 'POST' ? { body } : {}),
        signal: AbortSignal.timeout(5000),
        redirect: 'manual',
      });
    } catch (error) {
      const value = error as { name?: unknown; code?: unknown };
      throw new BankClientError(
        undefined,
        typeof value?.code === 'string'
          ? value.code
          : typeof value?.name === 'string'
            ? value.name
            : 'NETWORK_ERROR',
      );
    }
  }

  private async readJson(response: Response): Promise<unknown> {
    try {
      return await response.json() as unknown;
    } catch {
      throw new BankClientError(undefined, 'INVALID_RESPONSE');
    }
  }
}

export function createBankClient(config: Config): BankClient {
  return new BankClient(config.BANK_BASE_URL, config.BANK_API_SECRET);
}
