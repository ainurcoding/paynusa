import { existsSync } from 'node:fs';
import { z } from 'zod';
import { signRequest } from './signature.js';

const methodSchema = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const pathSchema = z.string().min(1).max(2048).regex(/^\/[^\s#]*$/);
const bodySchema = z.string().refine((value) => {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}, 'bodyJson harus berupa JSON yang valid');
const prefixSchema = z.tuple([methodSchema, pathSchema]);
const secretSchema = z.string().min(32);
const usage = 'Penggunaan: npm run sign -w services/bank-simulator -- <METHOD> <path> [bodyJson | --body-base64 <bodyBase64>]';

function fail(message: string, exitCode: number): void {
  console.error(message);
  process.exitCode = exitCode;
}

function loadLocalEnvironment(): boolean {
  if (!existsSync('.env')) return true;
  try {
    process.loadEnvFile('.env');
    return true;
  } catch {
    fail('File .env tidak dapat dibaca.', 1);
    return false;
  }
}

function parseArguments(args: string[]): [string, string, string] | null {
  const parsedPrefix = prefixSchema.safeParse(args.slice(0, 2));
  if (!parsedPrefix.success) return null;

  let bodyJson = '';
  if (args.length === 2) {
    return [...parsedPrefix.data, bodyJson];
  }
  if (args.length === 3) {
    bodyJson = args[2];
  } else if (args.length === 4 && args[2] === '--body-base64') {
    const encodedBody = args[3];
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encodedBody)) {
      return null;
    }
    bodyJson = Buffer.from(encodedBody, 'base64').toString('utf8');
  } else {
    return null;
  }

  if (!bodySchema.safeParse(bodyJson).success) return null;
  return [...parsedPrefix.data, bodyJson];
}

const parsedArguments = parseArguments(process.argv.slice(2));
if (!parsedArguments) {
  fail(usage, 2);
} else if (loadLocalEnvironment()) {
  const parsedSecret = secretSchema.safeParse(process.env.BANK_API_SECRET);
  if (!parsedSecret.success) {
    fail('BANK_API_SECRET tidak tersedia atau tidak valid.', 1);
  } else {
    const [method, path, bodyJson] = parsedArguments;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signRequest(parsedSecret.data, timestamp, method, path, bodyJson);
    console.log(`X-Timestamp: ${timestamp}`);
    console.log(`X-Signature: v1=${signature}`);
  }
}
