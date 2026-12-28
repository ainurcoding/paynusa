import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BankClient } from '../src/bank-client.js';

describe('BankClient', () => {
  it('menandatangani body POST mentah dan menambahkan header HMAC', async () => {
    const secret = 'synthetic-test-secret-with-enough-length';
    const reference = '6f1c1c1e-3a52-4c8e-9a64-1f5b8d0f2a11';
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const client = new BankClient('http://127.0.0.1:8600', secret, async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      const timestamp = (init?.headers as Record<string, string>)['X-Timestamp'];
      return Response.json({
        payment_id: 'pay_01HZX',
        reference,
        status: 'PENDING',
        created_at: new Date().toISOString(),
      }, { status: 202 });
    });

    await client.createPayment({
      reference,
      source_account: '1000000001',
      amount: '100000',
      currency: 'IDR',
    });

    const rawBody = String(capturedInit?.body);
    const timestamp = (capturedInit?.headers as Record<string, string>)['X-Timestamp'];
    const expected = createHmac('sha256', secret)
      .update(`${timestamp}.POST./v1/payments.${rawBody}`)
      .digest('hex');
    expect(capturedUrl).toBe('http://127.0.0.1:8600/v1/payments');
    expect((capturedInit?.headers as Record<string, string>)['X-Signature']).toBe(`v1=${expected}`);
  });

  it('menandatangani GET berdasarkan reference termasuk query string di path', async () => {
    const secret = 'synthetic-test-secret-with-enough-length';
    const reference = '6f1c1c1e-3a52-4c8e-9a64-1f5b8d0f2a11';
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const client = new BankClient('http://127.0.0.1:8600', secret, async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return Response.json({
        payment_id: `pay_${reference}`,
        reference,
        source_account: '1000000001',
        amount: '100000',
        currency: 'IDR',
        status: 'PENDING',
        failure_reason: null,
        updated_at: new Date().toISOString(),
      });
    });

    await client.getPaymentByReference(reference);

    const timestamp = (capturedInit?.headers as Record<string, string>)['X-Timestamp'];
    const expected = createHmac('sha256', secret)
      .update(`${timestamp}.GET./v1/payments?reference=${reference}.`)
      .digest('hex');
    expect(capturedUrl).toBe(`http://127.0.0.1:8600/v1/payments?reference=${reference}`);
    expect((capturedInit?.headers as Record<string, string>)['X-Signature']).toBe(`v1=${expected}`);
  });
});
