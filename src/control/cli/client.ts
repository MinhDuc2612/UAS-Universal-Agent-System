/** Call the shared UAS service from a command. It starts the service when none runs. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ensureService } from '../service.js';
import { say } from '../messages/index.js';
import type { PlainBody } from '../messages/plain.js';
import type { CliContext } from './index.js';

/** The service said no. `message` is its short text; `details` is the technical part. */
export class ServiceCallError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: string,
    /** Which problem it is, when the caller can do something about it. */
    readonly code?: string
  ) {
    super(message);
  }
}

export type Call = <T>(path: string, method?: string, body?: unknown, timeoutMs?: number) => Promise<T>;

export interface Service {
  readonly baseUrl: string;
  readonly token: string;
  readonly call: Call;
}

export async function openService(ctx: CliContext): Promise<Service> {
  const { baseUrl, token } = await ensureService(ctx.globalDir ?? join(homedir(), '.uas'));
  const call = async <T>(path: string, method = 'GET', body?: unknown, timeoutMs = 30_000): Promise<T> => {
    const res = await fetch(`${baseUrl}/api/v1/${path}`, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = (await res.json().catch(() => ({}))) as T & Partial<PlainBody> & { code?: unknown };
    if (!res.ok)
      throw new ServiceCallError(
        res.status,
        (typeof data.key === 'string' && say(data.key, data.values)) || data.error || `HTTP ${res.status}`,
        typeof data.details === 'string' ? data.details : undefined,
        typeof data.code === 'string' ? data.code : undefined
      );
    return data;
  };
  return { baseUrl, token, call };
}

export const connect = async (ctx: CliContext): Promise<Call> => (await openService(ctx)).call;
