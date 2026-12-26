/**
 * UAS — `uas serve` command (CC-002, M10).
 *
 * Start the native API server (IP-004) and serve the built dashboard
 * (`dashboard/dist`) from the same origin, so the dashboard can use relative
 * URLs with no CORS. Binds localhost by default (local-first). Runs until
 * SIGINT/SIGTERM.
 *
 *   uas serve [--port 8787] [--host 127.0.0.1] [--static <dir>]
 *
 * Owner key: UAS_API_KEY from the shell or private .env.
 * The dashboard is NOT required for runtime operation — `uas run` works without
 * it. This command simply hosts the API + the static dashboard together.
 */
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { defaultStaticDir, ensureService, ownService, ServiceError, stopService } from '../../service.js';
import { ApprovalQueue } from '../../../interop/api/approvals.js';
import { scrubSecrets } from '../../../infrastructure/observability/scrub.js';
import { UasApiServer } from '../../../interop/api/server.js';
import { flagBool, flagString, runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';
import type { ApiServerOptions } from '../../../interop/api/server.js';
import { buildProviderRouter, createRuntime, resolveHomeDir, type UasRuntime } from '../../../runtime/factory.js';
import { pullOrgPolicy } from '../../../security/org-policy.js';
import { applyRetention } from '../../../security/compliance.js';
import { startEvalSchedule } from '../../../evaluation/continuous.js';
import { IdentityStore, type Workspace } from '../../../security/identity.js';
import { OidcClient } from '../../../security/oidc.js';
import { SamlSso } from '../../../security/saml.js';
import { TenantEngines } from '../../../infrastructure/tenant-engines.js';

/**
 * IF-011 server mode: multi-user identity (SG-006) + RBAC (SG-018) + SSO, and
 * one runtime per shared workspace project (same storage, audit, and approvals
 * as the main runtime, so sessions and the audit trail stay in one place).
 */
/**
 * SG-017: with `orgPolicy.url` set, pull the org policy now and every 15 min,
 * so a published update reaches this instance without a restart. The policy
 * running server applies it at once (runtime.reloadPolicy).
 */
function keepOrgPolicyFresh(runtime: UasRuntime, ctx: CliContext): () => void {
  const { url, publicKey } = ctx.config.orgPolicy;
  if (url === undefined || publicKey === undefined) return () => undefined;
  const pull = (): void =>
    void pullOrgPolicy(url, {
      homeDir: resolveHomeDir(ctx.config),
      publicKey,
      audit: runtime.audit,
      actor: 'org-policy-sync',
      ...(process.env.UAS_ORG_TOKEN ? { token: process.env.UAS_ORG_TOKEN } : {}),
    })
      .then((r) => {
        if (!r.installed) return;
        runtime.reloadPolicy();
        ctx.out(`Org policy v${r.version} installed and applied.`);
      })
      .catch((err: unknown) => ctx.err(`Org policy pull failed: ${err instanceof Error ? err.message : String(err)}`));
  pull();
  const timer = setInterval(pull, 15 * 60_000).unref();
  return () => clearInterval(timer);
}

export function serverModeOptions(
  runtime: UasRuntime,
  ctx: CliContext,
  approvals: ApprovalQueue
): Pick<ApiServerOptions, 'identity' | 'oidc' | 'saml' | 'engines' | 'workspaceRuntime'> {
  const identity = new IdentityStore({ storage: runtime.storage, audit: runtime.audit });
  if (identity.orgs().length === 0) {
    ctx.err('Server mode: no users yet. Create the first admin: uas admin init --org <name> --admin <your name>');
  }
  const oidcConfig = ctx.config.server.oidc;
  const orgId = ctx.config.server.orgId ?? identity.orgs()[0]?.id;
  const samlConfig = ctx.config.server.saml;
  let oidc: ApiServerOptions['oidc'];
  let saml: ApiServerOptions['saml'];
  if (oidcConfig !== undefined || samlConfig !== undefined) {
    if (orgId === undefined) {
      ctx.err('SSO is configured but no org exists yet: SSO stays off until `uas admin init` runs.');
    } else {
      const secret = process.env.UAS_OIDC_CLIENT_SECRET;
      if (oidcConfig !== undefined) {
        oidc = { orgId, client: new OidcClient({ ...oidcConfig, ...(secret ? { clientSecret: secret } : {}) }) };
      }
      if (samlConfig !== undefined) saml = { orgId, sso: new SamlSso(samlConfig) };
    }
  }
  const engines = new TenantEngines(
    (ctx.config.server.engines ?? []).filter((e) => {
      const known = identity.org(e.orgId) !== undefined;
      if (!known) ctx.err(`server.engines: no org "${e.orgId}"; its engine is not started.`);
      return known;
    }),
    { audit: runtime.audit, log: (line) => ctx.err(line) }
  );
  const perWorkspace = new Map<string, UasRuntime>();
  const workspaceRuntime = (ws: Workspace): UasRuntime => {
    const dir = ws.projectDir!;
    let rt = perWorkspace.get(dir);
    if (rt === undefined) {
      rt = createRuntime({
        provider: buildProviderRouter(ctx.config, runtime.audit),
        cwd: dir,
        config: ctx.config,
        storage: runtime.storage,
        audit: runtime.audit,
        approver: approvals.approver,
      });
      perWorkspace.set(dir, rt);
    }
    return rt;
  };
  return {
    identity,
    engines,
    workspaceRuntime,
    ...(oidc !== undefined ? { oidc } : {}),
    ...(saml !== undefined ? { saml } : {}),
  };
}

/** The link signs the browser in. The key is shown on the user's own screen only, never in a file or a pipe. */
function signedInLink(base: string, key: string): string {
  return base + '/' + (process.stdout.isTTY ? '#token=' + encodeURIComponent(key) : '');
}

function startProblem(err: unknown): string {
  if (err instanceof ServiceError) return err.message;
  if ((err as NodeJS.ErrnoException | undefined)?.code === 'EADDRINUSE')
    return 'Port is busy. Choose another with --port.';
  return 'UAS could not start. Run uas serve --verbose.';
}

export const serveCommand: Command = {
  name: 'serve',
  description: 'serve the UAS API + dashboard (localhost)',
  usage:
    'uas serve [--background] [--restart] [--port 8787] [--static <dir>] [--server [--host <address>]] [--verbose]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const host = flagString(args, 'host') ?? '127.0.0.1';
    // Only the multi-user server (Docker, a company host) may listen beyond this computer.
    if (host !== '127.0.0.1' && !flagBool(args, 'server')) {
      ctx.err('Invalid host. Use 127.0.0.1.');
      return 2;
    }
    const portFlag = flagString(args, 'port') ?? '8787';
    const port = Number(portFlag);
    if (portFlag.trim() === '' || !Number.isInteger(port) || port < 0 || port > 65535) {
      ctx.err('Invalid --port. Choose a number from 0 to 65535.');
      return 2;
    }
    const customStaticDir = flagString(args, 'static');
    const child = flagBool(args, 'child');
    const home = (child ? process.env.UAS_SERVICE_HOME : undefined) ?? ctx.globalDir ?? join(homedir(), '.uas');
    try {
      if (flagBool(args, 'background') && !child) {
        const service = await ensureService(home, {
          ...(args.flags.has('port') ? { port } : {}),
          server: flagBool(args, 'server'),
          restart: flagBool(args, 'restart'),
          ...(customStaticDir !== undefined ? { staticDir: customStaticDir } : {}),
          warn: ctx.err,
        });
        if (flagBool(args, 'desktop')) {
          // The native wrapper supplies a private stdin/stdout pipe. Never emit a credential in terminal mode.
          if (process.stdin.isTTY || process.stdout.isTTY || process.env.UAS_DESKTOP_PIPE !== '1') return 2;
          const hello = await new Promise<string>((resolve) =>
            process.stdin.once('data', (chunk) => resolve(String(chunk).trim()))
          );
          process.stdin.pause();
          if (hello !== 'uas-desktop') return 2;
          process.stdout.write(
            'desktop ' + new URL(service.baseUrl).port + ' ' + Buffer.from(service.token).toString('base64') + '\n'
          );
        } else ctx.out('UAS dashboard: ' + signedInLink(service.baseUrl, service.token));
        return 0;
      }
      const owner = ownService(home, customStaticDir);
      try {
        const apiKey = owner.token;
        // Tool calls that need approval wait for the dashboard (none in 10 min = deny).
        const approvals = new ApprovalQueue();
        const { runtime, close } = runtimeFor(ctx, approvals.approver);
        const staticDir = customStaticDir ?? defaultStaticDir();

        let effectiveStaticDir: string | undefined;
        if (existsSync(staticDir)) {
          effectiveStaticDir = staticDir;
        } else {
          ctx.err(`dashboard build not found at ${staticDir} — serving API only (run: npm run build in dashboard/)`);
        }

        const serverMode: Partial<ApiServerOptions> = flagBool(args, 'server')
          ? serverModeOptions(runtime, ctx, approvals)
          : {};
        let finish!: () => void;
        const stopped = new Promise<void>((r) => {
          finish = r;
        });
        const server = new UasApiServer({
          stopService: finish,
          configDir: home,
          runtime,
          host,
          port,
          apiKey,
          approvals,
          ...serverMode,
          ...(effectiveStaticDir !== undefined ? { staticDir: effectiveStaticDir } : {}),
        });
        try {
          const bound = await server.listen();
          process.once('SIGINT', finish);
          process.once('SIGTERM', finish);
          owner.publish(bound);
          serverMode.engines?.start();
          const base = server.baseUrl(bound);
          ctx.out('UAS API: ' + base + '/api/v1');
          if (effectiveStaticDir) ctx.out('UAS dashboard: ' + signedInLink(base, apiKey));
          ctx.out('Press Ctrl+C to stop.');
          const stopPull = keepOrgPolicyFresh(runtime, ctx);
          // SG-007: enforce retention at start and once a day.
          const purge = (): void => void applyRetention(ctx.config.retention, runtime);
          purge();
          const retention = setInterval(purge, 86_400_000).unref();
          // EV-005: scheduled benchmarks, when `eval.schedule` is on.
          const stopEvals = startEvalSchedule(runtime, ctx.config.eval.schedule, ctx.out);

          await stopped;
          stopEvals();
          stopPull();
          clearInterval(retention);
          return 0;
        } finally {
          process.off('SIGINT', finish);
          process.off('SIGTERM', finish);
          await server.close();
          await serverMode.engines?.close();
          if (close) runtime.close();
        }
      } finally {
        owner.close();
      }
    } catch (err) {
      ctx.err(startProblem(err));
      if (flagBool(args, 'verbose')) ctx.err(String(scrubSecrets(err instanceof Error ? err.message : String(err))));
      return 1;
    }
  },
};

export const stopCommand: Command = {
  name: 'stop',
  description: 'Stop UAS',
  usage: 'uas stop [--force]',
  async run(args, ctx) {
    try {
      const active = await stopService(ctx.globalDir ?? join(homedir(), '.uas'), flagBool(args, 'force'));
      if (active) {
        ctx.err(`${active} chats are running. Run uas stop --force to quit.`);
        return 3;
      }
      ctx.out('UAS stopped.');
      return 0;
    } catch {
      ctx.err('UAS could not stop. Try again.');
      return 1;
    }
  },
};
