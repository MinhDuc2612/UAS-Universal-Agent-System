/**
 * UAS — `uas auth` command (IN-015): sign in to LLM subscription plans and key-sign-in providers.
 *
 *   uas auth list                                   plans, and why a plan is disabled
 *   uas auth login <id> [--save-to keychain|env]    official sign-in (device code, browser + PKCE, key exchange)
 *   uas auth logout <id>                            revoke at the provider and delete the token (one command)
 *
 * Tokens go to the OS keychain; a key from sign-in may go to ~/.uas/.env instead. Never printed.
 */
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { checkCloud, loginCloud } from '../../../runtime/cloud-control.js';
import { isCloud, cloudLogin, configuredCloud } from '../../../runtime/cloud-settings.js';
import { AuditLog, defaultAuditDir } from '../../../security/audit-log.js';
import { copilotStatus } from '../../../runtime/provider-settings.js';
import { copilotEnv } from '../../../intelligence/providers/copilot.js';
import { isReservedClientId, subscriptionPlans } from '../../../runtime/factory.js';
import { keyEnvName, providerKey, isProviderOn } from '../../../runtime/provider-switches.js';
import { isShellValue, saveKeyToKeychain, writeEnvValue } from '../../../infrastructure/config/env-file.js';
import { disabledReason, revokeTokens, signIn } from '../../../intelligence/providers/subscription.js';
import { defaultFetch } from '../../../intelligence/providers/http.js';
import { KeychainTokenStore, type TokenStore } from '../../../security/token-store.js';
import { flagString, type Command, type ParsedArgs, type CliContext } from '../index.js';
import { program } from '../../../security/programs.js';

const USAGE = 'uas auth <list | login <id> [--save-to keychain|env] | check <id> | logout <id>>';

/** Best effort: open the sign-in page in the default browser (no shell). */
function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  spawn(cmd as string, args as string[], { stdio: 'ignore', detached: true })
    .on('error', () => undefined)
    .unref();
}

/** Spec D2: a key from sign-in goes to the keychain (default) or ~/.uas/.env, never both. */
async function saveSignInKey(
  ctx: CliContext,
  id: string,
  key: string,
  saveTo: string,
  store: TokenStore
): Promise<void> {
  const envPath = join(ctx.globalDir ?? join(homedir(), '.uas'), '.env');
  const name = keyEnvName(ctx.config, id);
  if (name === undefined) throw new Error(`${id} does not use an API key`);
  const fromShell = isShellValue(name);
  if (saveTo === 'env') {
    writeEnvValue(envPath, name, key);
    await store.delete(id).catch(() => undefined); // no keychain here is fine: the key is in .env
    ctx.out(`Signed in. The key is in ${envPath} as ${name}.`);
  } else {
    let removedOld: boolean;
    try {
      removedOld = await saveKeyToKeychain(store, id, key, envPath, name);
    } catch (err) {
      // `set` succeeded and only the old .env copy could not be removed: the key is safe in the keychain.
      if ((await store.get(id).catch(() => undefined))?.accessToken === key) {
        throw new Error(
          `Signed in: the key is saved in the OS keychain, but the old ${name} in ${envPath} could not be removed ` +
            `(${err instanceof Error ? err.message : String(err)}). Remove that line by hand.`
        );
      }
      // The key exists at the provider now, but nothing here holds it. Never print it.
      throw new Error(
        `The key was created, but the OS keychain would not save it. Delete it at https://openrouter.ai/keys, ` +
          `then run: uas auth login ${id} --save-to env`
      );
    }
    if (removedOld) ctx.out(`Removed the old ${name} from ${envPath}.`);
    ctx.out('Signed in. The key is in the OS keychain.');
  }
  if (fromShell) ctx.out(`Note: ${name} is set in your shell, and UAS uses that key first.`);
}

async function loginCopilot(ctx: CliContext): Promise<number> {
  if (process.env.COPILOT_GITHUB_TOKEN) ctx.out('UAS uses COPILOT_GITHUB_TOKEN with the Copilot Requests permission.');
  else {
    const result = await new Promise<number | null>((resolve) => {
      const child = spawn(...program('copilot', ['login']), {
        shell: false,
        stdio: 'inherit',
        env: copilotEnv(process.env),
      });
      child.once('error', () => resolve(null));
      child.once('close', (code) => resolve(code ?? 1));
    });
    if (result !== 0) {
      ctx.err(
        result === null
          ? 'Copilot CLI is missing. Install with npm install -g @github/copilot or set COPILOT_GITHUB_TOKEN with Copilot Requests permission.'
          : 'Copilot CLI login failed.'
      );
      return 1;
    }
  }
  const status = await copilotStatus(ctx.config, ctx.runtime?.copilot, true);
  if (!status.signedIn) {
    ctx.err(
      status.locked ??
        'The isolated Copilot SDK could not use the CLI sign-in. Set COPILOT_GITHUB_TOKEN with Copilot Requests permission.'
    );
    return 1;
  }
  const audit = ctx.runtime?.audit ?? new AuditLog({ dir: defaultAuditDir(ctx.cwd) });
  audit.record({ action: 'subscription.signin', target: 'copilot', outcome: 'ok' });
  ctx.out(
    'Signed in to GitHub Copilot' +
      (status.login ? ' as ' + status.login : '') +
      '. Turn it on with uas provider on copilot.'
  );
  return 0;
}

export const authCommand: Command = {
  name: 'auth',
  description: 'sign in to LLM plans and key-sign-in providers (OAuth)',
  usage: USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [action = 'list', id] = args.positionals;
    const plans = subscriptionPlans(ctx.config);
    const store = ctx.tokenStore ?? new KeychainTokenStore();

    if (action === 'list') {
      for (const { adapter } of plans) {
        if (adapter.method === 'external') {
          const status = await copilotStatus(ctx.config, ctx.runtime?.copilot);
          ctx.out(
            'copilot      ' +
              adapter.name +
              ': ' +
              (status.locked ??
                (status.signedIn
                  ? 'signed in' + (status.login ? ' as ' + status.login : '') + ' (copilot-cli)'
                  : isProviderOn(ctx.config, 'copilot')
                    ? 'not signed in'
                    : 'off'))
          );
          continue;
        }
        const reason = disabledReason(adapter);
        const signedIn = reason === undefined && (await store.get(adapter.id).catch(() => undefined)) !== undefined;
        ctx.out(`${adapter.id.padEnd(12)} ${adapter.name}: ${reason ?? (signedIn ? 'signed in' : 'not signed in')}`);
      }
      return 0;
    }

    if (id && isCloud(id) && (action === 'check' || action === 'login' || action === 'logout')) {
      if (action === 'logout') {
        const command = id === 'azure' ? 'az logout' : id === 'bedrock' ? 'aws sso logout' : 'gcloud auth revoke';
        ctx.out('UAS stores no cloud login. To sign out of the cloud CLI, run ' + command);
        return 0;
      }
      const audit = ctx.runtime?.audit ?? new AuditLog({ dir: defaultAuditDir(ctx.cwd) });
      let ok = false;
      try {
        const fields = configuredCloud(id, ctx.config.providers[id]);
        if (action === 'login') {
          ctx.out(cloudLogin(id, fields));
          if (!(await loginCloud(id, fields, ctx.cloudRun))) {
            ctx.err(
              id === 'bedrock'
                ? 'AWS sign-in failed. Check the AWS CLI or run aws configure.'
                : 'Cloud login failed. Run the printed command in your terminal.'
            );
            return 1;
          }
        }
        const status = await checkCloud(id, fields, ctx.cloudRun);
        ok = status.ok;
        if (!ok) {
          ctx.err(status.message);
          return 1;
        }
        ctx.out(action === 'check' ? 'OK' : 'Signed in. Turn it on with uas provider on ' + id);
        return 0;
      } catch {
        ctx.err('Cloud sign-in failed. Check your CLI and provider settings.');
        return 1;
      } finally {
        audit.record({ action: 'provider.cloud.' + action, target: id, outcome: ok ? 'ok' : 'failed' });
      }
    }

    const plan = plans.find((p) => p.adapter.id === id);
    if (id === undefined || plan === undefined || (action !== 'login' && action !== 'logout')) {
      ctx.err(id !== undefined && plan === undefined ? `Unknown plan "${id}". See: uas auth list` : USAGE);
      return 2;
    }
    const { adapter } = plan;
    if (adapter.method === 'external') {
      if (action === 'logout') {
        ctx.out(adapter.signOutNote!);
        return 0;
      }
      if (args.flags.has('save-to')) {
        ctx.err('GitHub Copilot keeps its sign-in in Copilot CLI.');
        return 2;
      }
      return loginCopilot(ctx);
    }
    if (action === 'logout' && isReservedClientId(adapter.id)) {
      ctx.err(adapter.termsNote); // a reserved id names another keychain record: never delete it
      return 1;
    }
    try {
      if (action === 'login') {
        const saveTo = flagString(args, 'save-to') ?? 'keychain';
        if (saveTo !== 'keychain' && !(saveTo === 'env' && adapter.grant === 'key')) {
          ctx.err(
            adapter.grant === 'key'
              ? '--save-to must be "keychain" or "env"'
              : adapter.grant === 'token'
                ? `${adapter.name} sign-in gives a token that expires, so it stays in the keychain. ` +
                  `For .env, make an access token and set ${keyEnvName(ctx.config, adapter.id) ?? 'its key variable'}.`
                : `${adapter.name} keeps its sign-in in the OS keychain only`
          );

          return 2;
        }
        if ((adapter.grant === 'key' || adapter.grant === 'token') && saveTo === 'keychain') {
          // Check first: the sign-in must not finish with nowhere to put the result.
          await store.get(adapter.id).catch(() => {
            throw new Error(
              adapter.grant === 'token'
                ? `The OS keychain is not available. Use an access token instead: set ${keyEnvName(ctx.config, adapter.id) ?? 'its key variable'}.`
                : `The OS keychain is not usable. ` +
                    `No key was created. Run: uas auth login ${adapter.id} --save-to env`
            );
          });
        }

        const tokens = await signIn(adapter, {
          store,
          showCode: ({ userCode, verificationUri, verificationUriComplete }) =>
            ctx.out(`Open ${verificationUriComplete ?? verificationUri} and enter the code: ${userCode}`),
          openUrl: async (url) => {
            ctx.out(`Sign in in your browser. If it does not open, go to:\n  ${url}`);
            await (ctx.openUrl ?? openBrowser)(url);
          },
        });
        if (adapter.grant === 'key') {
          await saveSignInKey(ctx, adapter.id, tokens.accessToken, saveTo, store);
          return 0;
        }
        await store.set(adapter.id, tokens);
        ctx.out(`Signed in to ${adapter.name}. The token is in the OS keychain.`);
        return 0;
      }
      const tokens = await store.get(adapter.id);
      if (tokens !== undefined) {
        await revokeTokens(adapter.oauth, tokens, defaultFetch).catch((err: unknown) =>
          ctx.err(`Could not revoke at the provider (${err instanceof Error ? err.message : String(err)}).`)
        );
      }
      await store.delete(adapter.id);
      ctx.out(`Signed out of ${adapter.name}. The sign-in is removed from this machine.`);
      if ((adapter.grant === 'key' || adapter.grant === 'token') && providerKey(ctx.config, adapter.id) !== undefined) {
        ctx.out(
          `${keyEnvName(ctx.config, adapter.id) ?? 'The key'} is still set (shell or ~/.uas/.env). UAS uses it until you remove it.`
        );
      }
      if (adapter.signOutNote !== undefined) ctx.out(adapter.signOutNote);
      return 0;
    } catch (err) {
      ctx.err(err instanceof Error ? err.message : String(err));
      return 1;
    }
  },
};
