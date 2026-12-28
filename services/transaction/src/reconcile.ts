import type { Pool } from 'pg';
import type { BankPayment } from './bank-client.js';
import type { WalletAccount, WalletClient } from './wallet-client.js';
import {
  expireTopup,
  finalizeTopup,
  listTopupsForReconciliation,
  type Topup,
} from './topups.js';

interface BankApi {
  getPayment(paymentId: string): Promise<BankPayment>;
}

interface WalletApi {
  listAccounts(ownerRef: string, type: WalletAccount['type']): Promise<WalletAccount[]>;
  postJournal(input: Parameters<WalletClient['postJournal']>[0]): Promise<void>;
}

export interface ReconcileResult {
  checked: number;
  succeeded: number;
  failed: number;
  expired: number;
  pending: number;
  errors: number;
}

function isOlderThan24Hours(topup: Topup, now: Date): boolean {
  return now.getTime() - topup.created_at.getTime() >= 24 * 60 * 60 * 1000;
}

export async function reconcileTopups(
  pool: Pool,
  bank: BankApi,
  wallet: WalletApi,
  now: Date = new Date(),
): Promise<ReconcileResult> {
  const result: ReconcileResult = {
    checked: 0,
    succeeded: 0,
    failed: 0,
    expired: 0,
    pending: 0,
    errors: 0,
  };
  const topups = await listTopupsForReconciliation(pool);

  for (const topup of topups) {
    result.checked += 1;
    if (!topup.bank_payment_id) continue;

    try {
      const bankPayment = await bank.getPayment(topup.bank_payment_id);
      if (
        bankPayment.reference !== topup.id
        || bankPayment.amount !== topup.amount
        || bankPayment.source_account !== topup.source_account_number
        || bankPayment.currency !== 'IDR'
      ) {
        result.errors += 1;
        continue;
      }

      if (bankPayment.status === 'SUCCEEDED') {
        const [walletAccounts, clearingAccounts] = await Promise.all([
          wallet.listAccounts(topup.user_id, 'WALLET_USER'),
          wallet.listAccounts('bank-nusantara', 'TOPUP_CLEARING'),
        ]);
        const walletAccount = walletAccounts.find((account) => account.status === 'ACTIVE');
        const clearingAccount = clearingAccounts.find((account) => account.status === 'ACTIVE');
        if (!walletAccount || !clearingAccount) {
          result.errors += 1;
          continue;
        }
        await wallet.postJournal({
          idempotencyKey: `topup:${topup.id}`,
          transactionRef: topup.id,
          kind: 'TOPUP',
          lines: [
            { accountId: clearingAccount.id, direction: 'DEBIT', amount: topup.amount },
            { accountId: walletAccount.id, direction: 'CREDIT', amount: topup.amount },
          ],
        });
        await finalizeTopup(
          pool,
          topup.id,
          'SUCCEEDED',
          null,
          `evt_reconcile_${topup.id}`,
        );
        result.succeeded += 1;
        continue;
      }

      if (bankPayment.status === 'FAILED') {
        const expired = bankPayment.failure_reason === 'EXPIRED';
        if (expired) {
          await finalizeTopup(
            pool,
            topup.id,
            'EXPIRED',
            'EXPIRED',
            `evt_reconcile_${topup.id}`,
          );
          result.expired += 1;
        } else {
          await finalizeTopup(
            pool,
            topup.id,
            'FAILED',
            bankPayment.failure_reason,
            `evt_reconcile_${topup.id}`,
          );
          result.failed += 1;
        }
        continue;
      }

      if (isOlderThan24Hours(topup, now)) {
        await expireTopup(pool, topup.id, now);
        result.expired += 1;
      } else {
        result.pending += 1;
      }
    } catch {
      result.errors += 1;
    }
  }

  return result;
}
