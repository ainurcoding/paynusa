import { createHmac } from 'node:crypto';

export function signRequest(
  secret: string,
  timestamp: string,
  method: string,
  path: string,
  rawBody: Buffer | string,
): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${method}.${path}.`)
    .update(rawBody)
    .digest('hex');
}
