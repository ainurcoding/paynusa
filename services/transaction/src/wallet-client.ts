import { z } from 'zod';
import type { Config } from './config.js';

const accountSchema = z.object({
  id: z.string().uuid(),
  ownerRef: z.string(),
  type: z.enum(['WALLET_USER', 'WALLET_MERCHANT', 'TOPUP_CLEARING', 'REVENUE']),
  currency: z.string(),
  status: z.string(),
  balance: z.string().regex(/^-?[0-9]+$/),
});

export type WalletAccount = z.infer<typeof accountSchema>;

export interface JournalInput {
  idempotencyKey: string;
  transactionRef: string;
  kind: 'TOPUP';
  lines: Array<{
    accountId: string;
    direction: 'DEBIT' | 'CREDIT';
    amount: string;
  }>;
}

export class WalletClientError extends Error {
  constructor(readonly status?: number, readonly code?: string) {
    super('Wallet Service tidak dapat diproses');
    this.name = 'WalletClientError';
  }
}

export class WalletClient {
  constructor(
    private readonly baseUrl: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async listAccounts(ownerRef: string, type: WalletAccount['type']): Promise<WalletAccount[]> {
    const query = new URLSearchParams({ ownerRef, type });
    const response = await this.request(`/accounts?${query.toString()}`, 'GET');
    if (!response.ok) throw new WalletClientError(response.status);
    const parsed = z.array(accountSchema).safeParse(await this.readJson(response));
    if (!parsed.success) throw new WalletClientError(undefined, 'INVALID_RESPONSE');
    return parsed.data;
  }

  async postJournal(input: JournalInput): Promise<void> {
    const body = JSON.stringify(input);
    const response = await this.request('/journals', 'POST', body);
    if (!response.ok) throw new WalletClientError(response.status);
  }

  private async request(path: string, method: 'GET' | 'POST', body?: string): Promise<Response> {
    try {
      return await this.fetcher(new URL(path, this.baseUrl), {
        method,
        headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
        ...(body === undefined ? {} : { body }),
        signal: AbortSignal.timeout(5000),
        redirect: 'manual',
      });
    } catch (error) {
      const value = error as { name?: unknown; code?: unknown };
      throw new WalletClientError(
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
      throw new WalletClientError(undefined, 'INVALID_RESPONSE');
    }
  }
}

export function createWalletClient(config: Config): WalletClient {
  return new WalletClient(config.WALLET_BASE_URL);
}
