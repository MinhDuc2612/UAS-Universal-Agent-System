import { setTimeout as delay } from 'node:timers/promises';
import { connect } from '../client.js';
import { ask, Cancelled } from '../prompt.js';
import { addPack, cardLines } from './store.js';
import type { CatalogList } from '../../../ecosystem/store/contract.js';
import { explain, message, say } from '../../messages/index.js';
import { steps, type SetupOptions } from '../../setup-contract.js';
import type { SubscriptionStatus } from '../../../interop/api/subscriptions.js';
import { nextSteps } from '../help.js';
import { UAS_PROVIDER } from '../../../intelligence/providers/presets.js';
import { flagBool, flagString, type Command } from '../index.js';

export const setupCommand: Command = {
  name: 'setup',
  description: 'Choose a model and approvals',
  usage: 'uas setup [--model <id> --mode <mode> [--pack <id>] --yes] [--verbose]',
  async run(args, ctx) {
    const script =
      flagBool(args, 'yes') ||
      !process.stdin.isTTY ||
      !process.stdout.isTTY ||
      args.flags.has('model') ||
      args.flags.has('mode');
    const id = flagString(args, 'model');
    const pack = flagString(args, 'pack');
    let mode = flagString(args, 'mode');
    if (
      args.positionals.length ||
      [...args.flags.keys()].some((k) => !['model', 'mode', 'pack', 'yes', 'verbose'].includes(k)) ||
      (args.flags.has('yes') && !flagBool(args, 'yes')) ||
      (script && (!id || !mode || !flagBool(args, 'yes')))
    ) {
      ctx.err(explain({ status: 400 }, 'setup').text);
      ctx.err(setupCommand.usage);
      return 2;
    }
    const question = (label: string, choices?: readonly string[], secret = false, lines: readonly string[] = []) =>
      ask(label, choices, secret, { title: message('setup.title'), lines });
    try {
      const call = await connect(ctx);
      const { providers, modes } = await call<SetupOptions>('setup/options');
      const packs = args.flags.has('pack') || !script ? (await call<CatalogList>('store/catalog')).packs : [];
      // A wrong pack name must not leave a half-done setup.
      if (args.flags.has('pack') && !packs.some((p) => p.id === pack)) {
        ctx.err(`${message('store.none')} --pack ${packs.map((p) => p.id).join(' | ')}`);
        return 2;
      }
      if (!script) ctx.out(message('setup.title'));
      let provider = '',
        model = '';
      for (const [i, step] of steps.entries()) {
        const at = `${i + 1}/${steps.length}  `;
        if (step === 'model') {
          if (id) {
            const explicit = providers.find((p) => id.startsWith(p.id + '/'));
            const matches = providers.filter((p) => p.models.includes(id));
            const row = explicit ?? (matches.length === 1 ? matches[0] : undefined);
            if (!row || (!row.ready && !row.external)) throw new Error();
            provider = row.id;
            model = explicit ? id.slice(provider.length + 1) : id;
          } else {
            const skip = message('setup.skip');
            // UAS comes first, then what works now.
            const rank = (p: (typeof providers)[number]) => (p.id === UAS_PROVIDER.id ? 2 : Number(p.ready));
            const rows = [...providers].sort((a, b) => rank(b) - rank(a));
            const names = rows.map((p) => (p.ready ? `${p.name} · ${message('notch.ready')}` : p.name));
            const picked = await question(at + message('setup.provider'), [...names, skip]);
            if (picked === skip) {
              await call('setup', 'POST', { skip: true });
              return 0;
            }
            const row = rows[names.indexOf(picked)]!;
            provider = row.id;
            const path = 'settings/providers/' + provider;
            if (!row.ready) {
              if (row.external) {
                await question('uas auth login copilot', [message('setup.next')]);
              } else if (
                row.signIn &&
                (!row.key ||
                  (await question(message('setup.more'), [message('setup.signIn'), message('setup.key')])) ===
                    message('setup.signIn'))
              ) {
                let status = await call<SubscriptionStatus>(path + '/sign-in', 'POST', {});
                if (status.verificationUrl && /^https?:\/\/\S+$/.test(status.verificationUrl))
                  ctx.out(status.verificationUrl);
                if (status.userCode && /^[A-Za-z0-9-]+$/.test(status.userCode)) ctx.out(status.userCode);
                while (status.state === 'pending') {
                  await delay(500);
                  status = await call<SubscriptionStatus>(path + '/sign-in');
                }
                if (status.state !== 'signed-in') throw { status: 401 };
              } else {
                const where = row.keysUrl === undefined ? [] : [row.keysUrl];
                // A typing mistake must not end the setup. Ctrl+C does.
                for (let wrong = where; ;) {
                  const key = await question(`${at}${row.name}: ${message('setup.key')}`, undefined, true, wrong);
                  const r = await call<{ works?: boolean; offline?: true }>(path + '/key', 'PUT', { key });
                  if (r.works) break;
                  const problem = message(r.offline ? 'msg.network' : 'msg.auth');
                  wrong = [problem, ...where];
                  ctx.err(problem);
                }
              }
            }
            const models = row.models.length
              ? row.models
              : (await call<{ models: string[] }>('setup/models?provider=' + encodeURIComponent(provider))).models;
            model = await question(at + message('setup.model'), models.length ? models : undefined);
          }
        } else if (step === 'approvals') {
          if (!mode) {
            const labels = modes.map((m) => message('setup.' + m) + ' · ' + message('setup.hint.' + m));
            mode = modes[labels.indexOf(await question(at + message('setup.approvals'), labels))];
          }
          if (!mode || !modes.includes(mode)) throw new Error();
        } else if (step === 'starter-pack') {
          let chosen = packs.find((p) => p.id === pack);
          if (!script && !chosen) {
            const rows = packs.map((p) => `${p.name} · ${p.description}`);
            chosen = packs[rows.indexOf(await question(at + message('store.packs'), [message('setup.skip'), ...rows]))];
          }
          if (!chosen) continue;
          const names = await addPack(call, chosen, async (plans) => {
            const lines = plans.flatMap(cardLines);
            if (script) for (const line of lines) ctx.out(line);
            return (
              script ||
              (await question(chosen.name, [message('store.add'), message('store.cancel')], false, lines)) ===
                message('store.add')
            );
          });
          for (const name of names) ctx.out(say('store.done', { name }));
        } else {
          if (!script)
            await question(at + provider + ' / ' + model + '\n' + message('setup.enabled'), [message('setup.finish')]);
          await call('setup', 'POST', { provider, model, mode });
          ctx.out(`✓ ${provider} / ${model} · ${message('setup.' + mode)}`);
          if (!script) ctx.out(`\n${nextSteps()}`);
        }
      }
      return 0;
    } catch (error) {
      if (error instanceof Cancelled) return 1;
      const problem = explain(error, 'setup');
      ctx.err(problem.text);
      if (flagBool(args, 'verbose') && problem.details) ctx.err(problem.details);
      return 1;
    }
  },
};
