import { execFile } from 'node:child_process';
import { CloudCredential } from '../intelligence/providers/cloud-credential.js';
import type { CommandRunner } from '../security/token-store.js';
import type { AuditLog } from '../security/audit-log.js';
import {
  cloudFields,
  cloudLogin,
  cloudProblem,
  configuredCloud,
  isCloud,
  PLANNED_CLOUDS,
  type CloudId,
  type CloudFields,
} from './cloud-settings.js';
import { savedProviders, updateSavedProvider } from './provider-switches.js';
import type { ProviderRow } from './provider-settings.js';

export function cloudEnableError(row: ProviderRow): string | undefined {
  if (Object.hasOwn(PLANNED_CLOUDS, row.id)) return 'Cloud provider is not available yet';
  if (!isCloud(row.id)) return undefined;
  return cloudProblem(row.id, row.settings ?? {}, row.credential !== 'cloud-cli');
}

export function saveCloud(dir: string, id: CloudId, input: unknown, audit: AuditLog): void {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid cloud settings');
  const patch = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, v === '' ? undefined : v]));
  const prev = configuredCloud(id, savedProviders(dir)[id]);
  cloudFields(id, { ...prev, ...patch });
  updateSavedProvider(dir, id, patch);
  audit.record({ action: 'provider.cloud.set', target: id, outcome: 'ok', context: { fields: Object.keys(patch) } });
}
export type CloudStatus = { ok: boolean; message: string };
export async function checkCloud(id: CloudId, fields: CloudFields, run?: CommandRunner): Promise<CloudStatus> {
  try {
    await new CloudCredential(id, fields, run).get();
    return { ok: true, message: 'OK' };
  } catch (err) {
    const error = err as { code?: string; message?: string };
    return { ok: false, message: error.code === 'auth' && error.message ? error.message : 'Invalid cloud settings' };
  }
}

// Login is terminal-only. Forward input for account selection, never capture CLI output in logs.
export async function loginCloud(id: CloudId, fields: CloudFields, run?: CommandRunner): Promise<boolean> {
  const [program, ...args] = cloudLogin(id, cloudFields(id, fields)).split(' ');
  if (run) return (await run(program!, args)).code === 0;
  return new Promise((resolve) => {
    const child = execFile(
      program!,
      args,
      { shell: false, timeout: 300000, maxBuffer: 65536, killSignal: 'SIGKILL', windowsHide: true },
      (err) => resolve(!err)
    );
    child.stdin?.on('error', () => undefined);
    if (child.stdin && process.stdin.isTTY) {
      const stdin = child.stdin;
      process.stdin.pipe(stdin);
      child.once('close', () => {
        process.stdin.unpipe(stdin);
        process.stdin.pause();
      });
    }
  });
}
