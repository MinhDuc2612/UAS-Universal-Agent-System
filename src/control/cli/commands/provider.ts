/** `uas provider`: list providers and explicitly turn them on or off. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Command } from '../index.js';
import { providerRows } from '../../../runtime/provider-settings.js';
import { cloudEnableError, saveCloud } from '../../../runtime/cloud-control.js';
import { isCloud } from '../../../runtime/cloud-settings.js';
import { AuditLog, defaultAuditDir } from '../../../security/audit-log.js';
import { setProviderOn } from '../../../runtime/provider-switches.js';
import { KeychainTokenStore } from '../../../security/token-store.js';

const USAGE = 'uas provider <list | on <id> | off <id> | set <id> <field> <value>>';

export const providerCommand: Command = {
  name: 'provider',
  description: 'list providers and turn them on or off',
  usage: USAGE,
  async run(args, ctx) {
    const [action = 'list', id] = args.positionals;
    const globalDir = ctx.globalDir ?? join(homedir(), '.uas');
    const store = ctx.tokenStore ?? new KeychainTokenStore();
    if (action === 'set' && id && isCloud(id)) {
      const [, , field, value] = args.positionals;
      if (!field || value === undefined || args.positionals.length !== 4) {
        ctx.err(USAGE);
        return 2;
      }
      try {
        saveCloud(
          globalDir,
          id,
          { [field]: field === 'models' && value ? value.split(',').map((v) => v.trim()) : value },
          ctx.runtime?.audit ?? new AuditLog({ dir: defaultAuditDir(ctx.cwd) })
        );
        ctx.out('Saved ' + id + ' settings');
        return 0;
      } catch {
        ctx.err('Could not save cloud settings. Check the field and value.');
        return 2;
      }
    }

    const rows = await providerRows(ctx.config, {
      copilot: ctx.runtime?.copilot,
      signedIn: async (planId) => (await store.get(planId).catch(() => undefined)) !== undefined,
    });
    if (action === 'list') {
      let group = '';
      for (const row of rows) {
        if (row.group !== group) {
          group = row.group;
          ctx.out(`${group}:`);
        }
        const state = row.enabled ? 'on' : 'off';
        const lock = row.signInLocked !== undefined ? ' (sign-in locked)' : '';
        ctx.out(`  ${row.id.padEnd(14)} ${state.padEnd(4)} ${row.way.padEnd(12)} ${row.note ?? row.credential}${lock}`);
        if (row.signIn) ctx.out('    ' + row.signIn.command + ' ' + JSON.stringify(row.settings));
      }
      return 0;
    }
    if (id === undefined || (action !== 'on' && action !== 'off')) {
      ctx.err(USAGE);
      return 2;
    }
    if (!rows.some((row) => row.id === id)) {
      ctx.err(`Unknown provider "${id}". See: uas provider list`);
      return 2;
    }
    if (action === 'on') {
      const error = cloudEnableError(rows.find((row) => row.id === id)!);
      if (error) {
        ctx.err(error);
        return 2;
      }
    }
    setProviderOn(globalDir, id, action === 'on');
    ctx.out(`${id}: ${action}`);
    return 0;
  },
};
