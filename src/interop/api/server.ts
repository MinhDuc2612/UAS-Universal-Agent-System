/**
 * UAS — Native API server (IP-004).
 *
 * A dependency-free HTTP server (node:http) exposing the core operations over
 * REST, with Server-Sent Events (SSE) for streaming task progress. The server
 * binds **localhost by default** (local-first); a non-local bind requires an
 * explicit `host` and, when `apiKey` is set, a `Authorization: Bearer <key>`
 * header on every request.
 *
 * Endpoints:
 *   GET  /health              — liveness (no auth)
 *   GET  /api/v1/status       — runtime status (providers, counts, cwd)
 *   GET  /api/v1/providers    — registered provider ids + which are remote
 *   GET  /api/v1/hardware     — detected memory, GPUs, CPU, Ollama loaded models
 *   GET  /api/v1/doctor       — health checks (same as `uas doctor`)
 *   GET  /api/v1/cost         — calls, tokens, cost used + policy limits
 *   GET  /api/v1/approvals    — tool calls waiting for the user
 *   POST /api/v1/approvals/:id — decide one ({decision: approve|deny|stop})
 *   GET  /api/v1/models       — models across providers, and the config's price table (USD per 1M tokens)
 *   GET  /api/v1/models/hub   — Local Model Hub: installed + engine models, resources, endpoint
 *   GET  /api/v1/compat       — capability compatibility matrix + gaps (IP-010)
 *   GET  /api/v1/plugins      — discovered plugins and their state (IP-011)
 *   GET  /api/v1/sessions     — list sessions
 *   GET  /api/v1/sessions/:id — read a session
 *   GET  /api/v1/tasks        — tasks: running, blocked on an approval, or finished in the last 10 minutes
 *   POST /api/v1/tasks        — run a task (JSON body {task, model?, sessionId?})
 *   GET  /api/v1/tasks/:id/stream — SSE stream of a running task's events
 *   POST /api/v1/tasks/:id/stop — stop a task (its open approvals close as "stop"); its trace is GET /api/v1/runs/:id
 *   GET  /api/v1/memory?query= — search the memory vault
 *   GET  /api/v1/knowledge?query=&topK=&alpha= — hybrid search the knowledge base
 *   POST /api/v1/knowledge/ask — RAG: {query, model?} → grounded answer + citations
 *
 * The SSE stream is the "WS" surface: a long-lived, server-pushed channel that
 * works with plain `fetch`/EventSource and needs no extra dependency.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, normalize, resolve, sep } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { firstRun, finishSetup, setupModels, setupOptions, startModes } from '../../control/setup.js';
import type { ChatMessage } from '../../intelligence/providers/interface.js';
import type { AgentResult } from '../../runtime/agent-loop.js';
import { copilotStatus } from '../../runtime/provider-settings.js';
import { customProviderIdProblem, providerEndpoint, resolveHomeDir, type UasRuntime } from '../../runtime/factory.js';
import { workFolder } from '../../security/programs.js';
import { isLocalDestination } from '../../security/residency.js';
import { detectHardware } from '../../infrastructure/resource-cost/hardware.js';
import {
  checkJudges,
  getEvalRun,
  listEvalRuns,
  loadScenarios,
  newEvalId,
  runEval,
} from '../../evaluation/eval-harness.js';
import { getBenchRun, listBenchRuns, newBenchId, runBenchmark } from '../../evaluation/benchmarks.js';
import {
  approve,
  getProposal,
  HarnessError,
  listProposals,
  propose,
  reject,
  rollback,
  startTest,
  type Harness,
} from '../../evaluation/harness2/index.js';
import {
  EVENT_QUERIES,
  RUN_STATES,
  analyzeTraces,
  findTraceEvents,
  type EventQuery,
  type RunState,
  type TraceFilter,
} from '../../evaluation/observability-analytics.js';
import { SHORT_ANSWER_TOKENS } from '../../intelligence/providers/capabilities.js';
import { CapabilityFinder } from '../../ecosystem/store/find.js';
import { autoStore, markUsed, WorkLog } from '../../ecosystem/store/auto.js';
import { currentCatalog } from '../../ecosystem/store/catalog.js';
import { limitsOf } from '../../control/limits.js';
import { isReachable, runDoctorChecks, runDoctorFix } from '../../runtime/doctor.js';
import { countUnmatched } from '../../infrastructure/observability/unmatched.js';
import { PlainError } from '../../control/messages/plain.js';
import type { ApprovalDecision, ApprovalEvent, ApprovalQueue } from './approvals.js';
import { WorkflowManager, WorkflowSpecSchema } from './workflows.js';
import {
  NotchSchema,
  loadConfig,
  secureUrl,
  updateGlobalConfig,
  UasConfigSchema,
  type UasConfig,
} from '../../infrastructure/config/index.js';
import { isShellValue, writeEnvValue } from '../../infrastructure/config/env-file.js';
import { listTraces, readTrace } from '../../infrastructure/observability/tracer.js';
import { AgentInputSchema } from '../../runtime/agents.js';
import type { StorageBackend } from '../../runtime/storage/index.js';
import { pickModelFor } from '../../runtime/orchestration/model-pick.js';
import {
  discoverProviderModels,
  ProviderSaveInputSchema,
  ProviderTestInputSchema,
  saveProviderModels,
  removeProviderModel,
  ProviderRemoveInputSchema,
} from '../../runtime/provider-setup.js';
import { saveCloud, checkCloud, cloudEnableError, type CloudStatus } from '../../runtime/cloud-control.js';
import { isCloud, configuredCloud, PLANNED_CLOUDS } from '../../runtime/cloud-settings.js';
import type { CommandRunner } from '../../security/token-store.js';
import { checkKey, providerRows } from '../../runtime/provider-settings.js';
import {
  keyEnvName,
  PROVIDER_ID,
  setProviderOn,
  updateSavedProvider,
  providerKey,
} from '../../runtime/provider-switches.js';
import { SubscriptionSessionError, SubscriptionSessions } from './subscriptions.js';
import { OllamaPulls } from './ollama-pulls.js';
import type { SaveMemoryInput } from '../../runtime/memory/vault.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { ZodError } from 'zod';
import {
  IdentityError,
  can,
  requiredPermission,
  type IdentityStore,
  type Principal,
  type Role,
  type SessionAccess,
  type User,
  type Workspace,
} from '../../security/identity.js';
import type { OidcClient, PendingLogin } from '../../security/oidc.js';
import type { SamlSso } from '../../security/saml.js';
import { WorkItems } from '../../runtime/work-items.js';
import { adminRoute, type AdminContext, type AdminHandler } from './admin.js';
import { capabilityRoute } from './capabilities.js';
import { createStore, storeRoute } from './store.js';
import { lend, LendSchema, MAX_LEND_BYTES } from './lend.js';
import { chatRoute, scheduleRoute } from './chats.js';
import { findComfy, isComfy, PictureStudio } from '../../control/chat/pictures.js';
import { PHONE_PASS, PhoneDoor, phoneMay } from './phone.js';
import {
  newRelayCode,
  newRelayKey,
  PHONE_RELAY_CODE,
  PHONE_RELAY_KEY,
  RelayBridge,
  type RelayBridgeOptions,
} from './relay.js';
import { newPass, PictureShare, readCode, SHARE_CODE, SHARE_PASS } from '../../control/chat/share.js';
import { ChatEngine } from '../../control/chat/engine.js';
import { Schedules } from '../../control/chat/schedules.js';
import { SelfUpdate } from '../../control/self-update.js';
import { RuntimePool } from '../../control/chat/pool.js';
import type { Store } from '../../ecosystem/store/index.js';
import { ServiceEvents } from './service-events.js';
import { UAS_VERSION } from '../../runtime/factory.js';
import { API_ROUTES } from './routes.js';
import { WorkerPool, workerRoute } from '../../infrastructure/distributed/index.js';
import type { TenantEngines } from '../../infrastructure/tenant-engines.js';
import {
  engineMeter,
  openAiForwarder,
  TenantRegistry,
  tenantRoute,
  type ModelForwarder,
} from '../../infrastructure/tenancy.js';

export interface ApiServerOptions {
  readonly stopService?: () => void;
  /** IF-005: the worker pool (default: a new in-memory pool). */
  readonly workers?: WorkerPool;
  /** IF-014: tenant registry for the shared model server (default: under the runtime's home dir). */
  readonly tenants?: TenantRegistry;
  /** IF-014: engines the server runs for single orgs, each on its own GPU. */
  readonly engines?: TenantEngines;
  /** IF-014: how tenant chats reach the model server (default: the model hub's OpenAI endpoint). */
  readonly forwardModel?: ModelForwarder;
  /** The composed runtime to serve. */
  readonly runtime: UasRuntime;
  /** Bind host. Defaults to `127.0.0.1` (localhost). */
  readonly host?: string;
  /** Bind port. 0 lets the OS pick a free port (used by tests). */
  readonly port?: number;
  /** For tests: where the door for the phone is, in place of the Tailscale address. */
  readonly phoneAt?: { readonly address?: () => string | undefined; readonly port?: number };
  /** For tests: where the bridge for the phone goes, in place of `.env`. */
  readonly relayAt?: RelayBridgeOptions;
  /** When set, every /api/v1 request requires `Authorization: Bearer <key>`. */
  readonly apiKey?: string;
  /**
   * Optional directory of static files to serve (the built dashboard, M10).
   * When set, non-API GET requests are served from this directory with an SPA
   * fallback to `index.html`. The API remains the source of truth; the static
   * files are read-only and never bypass the auth boundary (only `/health` and
   * the dashboard assets are open).
   */
  readonly staticDir?: string;
  /** Approval queue whose `approver` the runtime uses; enables the dashboard approval gate. */
  readonly approvals?: ApprovalQueue;
  /** Dir of the global `config.json` the routing editor writes (CC-005). Default `~/.uas`. */
  readonly configDir?: string;
  /**
   * Server mode (IF-011): multi-user sign-in (SG-006). Callers authenticate
   * with their own API key or SSO login token; roles are enforced on every
   * route (SG-018). `apiKey`, when also set, is a bootstrap admin key.
   */
  readonly identity?: IdentityStore;
  /** SSO over OIDC (SG-018): `/auth/login` → IdP → `/auth/callback`. New users join `orgId`. */
  readonly oidc?: { readonly client: OidcClient; readonly orgId: string };
  /** SSO over SAML 2.0 (SG-018): `/auth/saml/login` → IdP → `/auth/saml/acs`. New users join `orgId`. */
  readonly saml?: { readonly sso: SamlSso; readonly orgId: string };
  /** A runtime rooted at a shared workspace's project dir (same storage); default: the main runtime. */
  readonly workspaceRuntime?: (workspace: Workspace) => UasRuntime;
  /** Test seam for OAuth sessions (memory token store + fake OAuth); production uses the OS keychain. */
  readonly subscriptionSessions?: SubscriptionSessions;
  readonly cloudRun?: CommandRunner;
  /** More admin routes (kill switch, org policy, ...), tried after the built-in ones. */
  readonly adminHandlers?: readonly AdminHandler[];
  /** EV-003: the runtime a new config is tested on. Default: one built from that config. */
  readonly harnessRuntime?: (config: UasConfig, storage: StorageBackend) => UasRuntime;
  /** For tests: the free memory that pictures look at. */
  readonly freeBytes?: () => Promise<number | undefined>;
}

/** The caller in local mode (one key, one user): full access, like the CLI. */
const LOCAL_ADMIN: User = {
  id: 'local',
  name: 'Local user',
  kind: 'human',
  role: 'admin',
  orgId: '',
  disabled: false,
  createdAt: '',
};
/** The caller holding the server's bootstrap key in server mode. */
const BOOTSTRAP_ADMIN: User = { ...LOCAL_ADMIN, id: 'bootstrap-admin', name: 'Server key', kind: 'service' };
/** How long an SSO login may take between /auth/login and the callback. */
const LOGIN_TTL_MS = 10 * 60_000;
/**
 * The browser that starts an SSO login gets this cookie, and only that browser may
 * finish it. Without it, an attacker could finish their own login in a victim's
 * browser (login CSRF) and collect what the victim then does in that account.
 */
/** How long running requests may still take when the server stops. */
const HOUR_MS = 3_600_000;
const CLOSE_GRACE_MS = 3000;

const SSO_COOKIE = 'uas_sso_';

/** One cookie per login, so two tabs can sign in at the same time. */
function ssoCookie(login: string, attributes: string, maxAgeS = LOGIN_TTL_MS / 1000): string {
  return `${SSO_COOKIE}${login}=1; Path=/auth; HttpOnly; Max-Age=${maxAgeS}; ${attributes}`;
}

/** Does the request carry the cookie of this login? */
function hasSsoCookie(req: IncomingMessage, login: string): boolean {
  return login !== '' && (req.headers.cookie ?? '').split(/;\s*/).includes(`${SSO_COOKIE}${login}=1`);
}

/** Lax: the OIDC provider sends the browser back with a top-level GET, which carries Lax cookies. */
const oidcCookie = (https: boolean): string => `SameSite=Lax${https ? '; Secure' : ''}`;
/** The SAML IdP sends it back with a cross-site POST: only a None cookie travels, and None needs https. */
const samlCookie = (https: boolean): string => (https ? 'SameSite=None; Secure' : 'SameSite=Lax');

/** A failed sign-in: back to the dashboard's sign-in page for a person, JSON for a program. */
function refuseSso(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  why: 'expired' | 'disabled' | 'failed',
  error: string
): void {
  if (!(req.headers.accept ?? '').includes('text/html')) return sendJson(res, status, { error });
  res.writeHead(302, { location: `/#sign-in=${why}` });
  res.end();
}

const execFileAsync = promisify(execFile);

/** A trace file name: what `RunObserver` writes (a UUID); also blocks path tricks. */
const RUN_ID = /^[A-Za-z0-9_-]{1,100}$/;
/** Runs the Monitor lists (newest first). */
const MAX_RUNS = 50;

/** Branch + worktrees of the git repo at `cwd`; null when it is not a repo or git is missing. */
async function gitInfo(cwd: string): Promise<{
  branch: string;
  worktrees: { path: string; head?: string; branch?: string; detached?: boolean }[];
} | null> {
  try {
    const opts = { cwd: workFolder(cwd), timeout: 3000, windowsHide: true };
    const branch = (await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], opts)).stdout.trim();
    const raw = (await execFileAsync('git', ['worktree', 'list', '--porcelain'], opts)).stdout;
    const worktrees = raw
      .split('\n\n')
      .filter((block) => block.trim() !== '')
      .map((block) => {
        const wt: { path: string; head?: string; branch?: string; detached?: boolean } = { path: '' };
        for (const line of block.split('\n')) {
          if (line.startsWith('worktree ')) wt.path = line.slice(9);
          else if (line.startsWith('HEAD ')) wt.head = line.slice(5);
          else if (line.startsWith('branch ')) wt.branch = line.slice(7).replace(/^refs\/heads\//, '');
          else if (line === 'detached') wt.detached = true;
        }
        return wt;
      });
    return { branch, worktrees };
  } catch {
    return null;
  }
}

/** One Monitor row from a trace: what ran, its state, and how many tool calls and risk events. */
function runSummary(dir: string, id: string): Record<string, unknown> {
  const events = readTrace(join(dir, `${id}.jsonl`));
  const first = events[0];
  const last = events[events.length - 1];
  const end = events.find((e) => e.kind === 'run.end');
  const status = [...events].reverse().find((e) => e.kind === 'status');
  return {
    id,
    note: typeof first?.data['note'] === 'string' ? first.data['note'] : '',
    state:
      end !== undefined ? (end.data['ok'] === true ? 'completed' : 'failed') : (status?.data['state'] ?? 'running'),
    startedAt: first?.ts,
    updatedAt: last?.ts,
    events: events.length,
    toolCalls: events.filter((e) => e.kind === 'tool.call').length,
    risks: events.filter((e) => e.kind === 'risk').length,
  };
}

/** A zod error as one readable line. */
function zodMessage(err: ZodError): string {
  return err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
}

/** The memory fields a dashboard may send (the vault validates kind/scope and rejects secrets). */
function memoryInput(body: Record<string, unknown>): SaveMemoryInput {
  const title = typeof body['title'] === 'string' ? body['title'].trim() : '';
  const text = typeof body['body'] === 'string' ? body['body'] : '';
  if (title === '' || text.trim() === '') throw new HttpError(400, '`title` and `body` are required');
  const tags = Array.isArray(body['tags']) ? body['tags'].filter((t): t is string => typeof t === 'string') : [];
  return {
    title,
    body: text,
    ...(typeof body['kind'] === 'string' ? { kind: body['kind'] as NonNullable<SaveMemoryInput['kind']> } : {}),
    ...(typeof body['scope'] === 'string' ? { scope: body['scope'] as NonNullable<SaveMemoryInput['scope']> } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    sourceHarness: 'dashboard',
  };
}

/** MIME types for the dashboard's static assets. */
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/** Resolve a request path to a file inside `root`, or null if it escapes it. */
function resolveStaticFile(root: string, urlPath: string): string | null {
  const rel = normalize(urlPath).replace(/^([/\\])+/, '');
  const candidate = resolve(root, rel);
  // Guard against path traversal: the candidate must stay within `root`.
  if (candidate !== root && !candidate.startsWith(root + sep)) return null;
  return candidate;
}

/** A tracked in-flight task and its SSE subscribers. */
interface ActiveTask {
  readonly modelLabel: string;
  readonly id: string;
  /** What the user asked, the agent that runs it, who asked, and when (`GET /api/v1/tasks`). */
  readonly task: string;
  readonly agent?: string;
  readonly actor?: string;
  readonly startedAt: number;
  /** The session: the one given, else the one the run made (known when it ends). */
  sessionId?: string | undefined;
  iteration: number;
  /** Set when the run ends (`cancelled` = stopped by the user). */
  ok?: boolean;
  stopReason?: string;
  readonly result: Promise<AgentResult>;
  readonly events: Array<{ type: string; [key: string]: unknown }>;
  readonly listeners: Set<(event: { type: string; [key: string]: unknown }) => void>;
  done: boolean;
  /** Cancels the run (the dashboard's "stop"). */
  readonly abort: AbortController;
}

/** Largest accepted request body. */
const MAX_BODY_BYTES = 1024 * 1024;
/** How long a finished task stays available for stream replay. */
const FINISHED_TASK_TTL_MS = 10 * 60_000;

/** A session's title for lists: its first user text, cut to 120 characters (CC-022). */
function titleOf(messages: readonly ChatMessage[]): { title?: string } {
  for (const m of messages) {
    if (m.role !== 'user') continue;
    const text = m.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join(' ')
      .trim();
    if (text !== '') return { title: text.length > 120 ? `${text.slice(0, 119)}…` : text };
  }
  return {};
}
/** Hosts that only this machine can reach. */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** An error that maps to an HTTP status (anything else is a 500). */
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

function hostnameOf(hostHeader: string): string {
  try {
    return new URL(`http://${hostHeader}`).hostname;
  } catch {
    return '';
  }
}

/** Read a request body (max `MAX_BODY_BYTES`). */
function readBody(req: IncomingMessage, max = MAX_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        rejectPromise(new HttpError(413, `Request body over ${max} bytes`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks)));
    req.on('error', rejectPromise);
  });
}

/** Read and parse a JSON object request body. */
async function readJsonBody(req: IncomingMessage, max?: number): Promise<Record<string, unknown>> {
  const raw = await readBody(req, max);
  if (raw.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch (err) {
    throw new HttpError(400, `Invalid JSON body: ${String(err)}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'JSON body must be an object');
  }
  return parsed as Record<string, unknown>;
}

function intParam(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return undefined;
  return n;
}

function floatParam(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const n = Number(value);
  if (Number.isNaN(n) || n < 0 || n > 1) return undefined;
  return n;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * The UAS native API server.
 */
export class UasApiServer {
  private readonly server: Server;
  private readonly runtime: UasRuntime;
  private readonly host: string;
  private readonly port: number;
  private readonly apiKey: string | undefined;
  private readonly staticDir: string | undefined;
  private readonly phoneAt: ApiServerOptions['phoneAt'];
  private readonly relayAt: ApiServerOptions['relayAt'];
  private readonly summaries = new ServiceEvents();
  private readonly stopService: ApiServerOptions['stopService'];
  private stopping = false;
  private store: Store | undefined;
  private engine: ChatEngine | undefined;
  private readonly schedules: Schedules;
  private readonly update: SelfUpdate;
  private pool: RuntimePool | undefined;
  private readonly tasks = new Map<string, ActiveTask>();
  private readonly approvals: ApprovalQueue | undefined;
  private readonly configDir: string;
  private readonly workflows: WorkflowManager;
  private readonly identity: IdentityStore | undefined;
  private readonly oidc: ApiServerOptions['oidc'];
  private readonly saml: ApiServerOptions['saml'];
  private readonly workspaceRuntime: ((workspace: Workspace) => UasRuntime) | undefined;
  private readonly adminHandlers: readonly AdminHandler[];
  private readonly harnessRuntime: ApiServerOptions['harnessRuntime'];
  private readonly freeBytes: ApiServerOptions['freeBytes'];
  /** IF-005: remote workers and their task queue. */
  readonly workers: WorkerPool;
  /** IF-014: per-tenant models, limits, and data on the shared model server. */
  readonly tenants: TenantRegistry;
  private readonly forwardModel: ModelForwarder;
  private readonly subscriptions: SubscriptionSessions;
  private readonly cloudRun: CommandRunner | undefined;
  private readonly cloudChecks = new Map<string, Promise<CloudStatus>>();
  private readonly ollamaPulls: OllamaPulls;
  /** SSO logins between /auth/login and /auth/callback, by `state`. */
  private readonly pendingLogins = new Map<string, { pending: PendingLogin; expires: number }>();

  constructor(options: ApiServerOptions) {
    this.stopService = options.stopService;
    this.schedules = new Schedules(options.runtime.storage, options.runtime.audit, () => this.chats());
    this.runtime = options.runtime;
    this.identity = options.identity;
    this.oidc = options.oidc;
    this.saml = options.saml;
    this.workspaceRuntime = options.workspaceRuntime;
    this.workers =
      options.workers ?? new WorkerPool({ audit: options.runtime.audit, storage: options.runtime.storage });
    this.tenants =
      options.tenants ??
      new TenantRegistry({
        storage: options.runtime.storage,
        root: join(resolveHomeDir(options.runtime.config), 'tenants'),
        audit: options.runtime.audit,
        engines: options.engines,
        meter: engineMeter(
          () => options.runtime.modelHub.endpoint(),
          (port) => options.engines?.pid(port)
        ),
      });
    this.forwardModel = options.forwardModel ?? openAiForwarder(() => options.runtime.modelHub.endpoint());
    this.adminHandlers = options.adminHandlers ?? [];
    this.harnessRuntime = options.harnessRuntime;
    this.freeBytes = options.freeBytes;
    this.approvals = options.approvals;
    this.configDir = options.configDir ?? join(homedir(), '.uas');
    this.update = new SelfUpdate({ active: () => this.activeTasks(), home: this.configDir });
    this.cloudRun = options.cloudRun;
    this.subscriptions =
      options.subscriptionSessions ??
      new SubscriptionSessions(undefined, undefined, options.runtime.audit, join(this.configDir, '.env'));
    this.subscriptions.copilotStatus = () => copilotStatus(this.runtime.config, this.runtime.copilot);
    this.subscriptions.onKeySaved = () => void this.reloadSettings(); // a new sign-in key replaces the one loaded from .env
    this.ollamaPulls = new OllamaPulls(options.runtime.modelHub);
    // Approvals asked by a workflow's tasks name the workflow, so "stop" on one stops it.
    this.workflows = new WorkflowManager(
      (o, workflowId) =>
        this.approvals !== undefined
          ? this.approvals.runFor(workflowId, () => this.runtime.runTask(o))
          : this.runtime.runTask(o),
      (task) => pickModelFor(this.runtime, task),
      this.runtime.storage
    );
    if (this.approvals !== undefined) {
      // A waiting approval shows in its task's stream; "stop" cancels the task.
      this.approvals.onChange = (event: ApprovalEvent) => {
        this.summaries.approval(event);
        if (this.engine?.approval(event) === true) return;
        const taskId = event.type === 'approval' ? event.approval.taskId : event.taskId;
        const active = taskId !== undefined ? this.tasks.get(taskId) : undefined;
        if (active === undefined) return;
        this.summaries.status(active, this.runtime, event.type === 'approval' ? 'waiting' : 'working');
        const record = { ...event };
        active.events.push(record);
        for (const listener of active.listeners) listener(record);
      };
      this.approvals.onStop = (taskId) => {
        const task = this.tasks.get(taskId);
        if (task !== undefined) task.abort.abort();
        else this.workflows.stop(taskId);
      };
    }
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 0;
    this.apiKey = options.apiKey === '' ? undefined : options.apiKey;
    this.staticDir = options.staticDir;
    this.phoneAt = options.phoneAt;
    this.relayAt = options.relayAt;
    this.server = createServer((req, res) => this.answer(req, res));
  }

  private answer(req: IncomingMessage, res: ServerResponse, phone = false): void {
    this.handle(req, res, phone).catch((err) => {
      const status = err instanceof HttpError || err instanceof IdentityError ? err.status : 500;
      if (!res.headersSent) sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
      else res.end();
    });
  }

  private workLog?: WorkLog;
  private readonly autoTimers: NodeJS.Timeout[] = [];

  private work(): WorkLog {
    return (this.workLog ??= new WorkLog(this.runtime.storage));
  }

  /** One short question to the user's own default model. */
  private async ask(prompt: string): Promise<string> {
    const model = this.runtime.config.defaultModel;
    if (model === undefined) return '';
    const r = await this.runtime.infer({
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: SHORT_ANSWER_TOKENS,
      temperature: 0,
    });
    return r.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  }

  /** The auto Store pass. It asks the model at most once a week; a failure waits for the next week. */
  private autoPass(): void {
    if (!this.runtime.config.chat.autoAdd) return;
    void autoStore({
      store: this.storeOf(),
      catalog: () => currentCatalog(resolveHomeDir(this.runtime.config)),
      work: this.work(),
      storage: this.runtime.storage,
      ask: (prompt) => this.ask(prompt),
      on: () => this.runtime.config.chat.autoAdd,
      turnOn: () => this.runtime.config.chat.autoOn,
      cwd: this.runtime.cwd,
      tell: (change) => this.summaries.store(change),
    }).catch(() => {});
  }

  /** Start listening. Resolves with the bound port. */
  async listen(): Promise<number> {
    // Anyone on the network could run agents on this machine: never without a key.
    if (!LOOPBACK.has(this.host) && this.apiKey === undefined && this.identity === undefined) {
      throw new Error(`Refusing to listen on ${this.host} without an apiKey (only loopback may run keyless)`);
    }
    if (this.host !== '127.0.0.1' && this.identity === undefined)
      throw new Error('UAS requires 127.0.0.1. Check the host.');
    await new Promise<void>((resolvePromise, rejectPromise) => {
      this.server.once('error', rejectPromise);
      this.server.listen(this.port, this.host, () => resolvePromise());
    });
    if (this.identity === undefined)
      this.phone = new PhoneDoor((req, res) => this.answer(req, res, true), this.phoneAt);
    // Through the site nobody needs Tailscale: the phone door has two ways in.
    if (this.identity === undefined)
      this.relay = new RelayBridge((req, res) => this.answer(req, res, true), this.relayAt);
    if (this.identity === undefined)
      this.share = new PictureShare({
        pass: () => process.env[SHARE_PASS],
        make: async (...job) => {
          // One that uses another computer itself does not pass it on: two could ask each other for ever.
          if (!this.pictures().on || this.pictures().there) throw new PlainError('pic.off');
          return this.pictures().make(...job);
        },
        installers: join(this.configDir, 'installers'),
      });
    const address = this.server.address() as AddressInfo | null;
    // The auto Store looks a minute after the start, then once an hour (it asks the model at most once a week).
    this.autoTimers.push(
      setTimeout(() => this.autoPass(), 60_000),
      setInterval(() => this.autoPass(), HOUR_MS),
      setInterval(() => void (this.stopping || this.schedules.tick().catch(() => {})), 20_000)
    );
    if (this.identity === undefined && this.stopService !== undefined) {
      void this.update.auto(true);
      this.autoTimers.push(setInterval(() => void this.update.auto(false), HOUR_MS));
    }
    for (const timer of this.autoTimers) timer.unref();
    return address?.port ?? 0;
  }

  /** What a stop would cut off. */
  private activeTasks(): number {
    const workers = this.workers.stats();
    return (
      [...this.tasks.values()].filter((t) => !t.done).length +
      this.workflows.list().filter((w) => w.status === 'running' || w.status === 'waiting').length +
      workers.queued +
      workers.running +
      (this.engine?.running ?? 0) +
      this.ollamaPulls.active
    );
  }

  /** Stop the server and close the runtime. */
  async close(): Promise<void> {
    for (const timer of this.autoTimers) clearTimeout(timer);
    this.update.close();
    this.summaries.close();
    this.workflows.close();
    await this.subscriptions.close();
    await this.ollamaPulls.close();
    this.store?.close();
    this.share?.close();
    this.phone?.close();
    this.relay?.close();
    this.studio?.close();
    this.engine?.close();
    await this.engine?.copiesRemoved();
    this.pool?.close();
    this.approvals?.close();
    for (const task of this.tasks.values()) {
      if (!task.done) task.abort.abort();
      for (const listener of task.listeners) listener({ type: 'done' });
    }
    // Browsers hold spare connections that never send a request: alone, `close` waits a minute for them.
    const force = setTimeout(() => this.server.closeAllConnections(), CLOSE_GRACE_MS);
    await new Promise<void>((resolvePromise) => this.server.close(() => resolvePromise()));
    clearTimeout(force);
  }

  /** A change in the Store is used from the next run on: no restart. */
  private async reloadContent(): Promise<void> {
    await this.runtime.reloadContent(loadConfig({ globalDir: this.configDir, cwd: this.runtime.cwd }));
    await this.pool?.reloadContent();
  }

  private storeOf(): Store {
    return (this.store ??= createStore(this.runtime, this.configDir, () => this.reloadContent()));
  }

  private studio: PictureStudio | undefined;
  private pictures(): PictureStudio {
    return (this.studio ??= new PictureStudio({
      dir: join(resolveHomeDir(this.runtime.config), 'pictures'),
      settings: () => ({ ...this.runtime.config.pictures, code: process.env[SHARE_CODE] }),
      ...(this.freeBytes !== undefined ? { freeBytes: this.freeBytes } : {}),
    }));
  }
  /** Pictures for another computer. Not on a company server: many people use that one. */
  private share: PictureShare | undefined;
  private phone: PhoneDoor | undefined;
  /** The bridge for the phone through the UAS site. */
  private relay: RelayBridge | undefined;

  /** Chats need someone who answers questions, so there is no engine without the approval queue. */
  private chats(): ChatEngine | undefined {
    if (this.engine !== undefined || this.approvals === undefined) return this.engine;
    const pool = (this.pool = new RuntimePool(this.runtime, this.configDir, this.approvals.approver));
    this.engine = new ChatEngine({
      base: this.runtime,
      runtimeFor: (cwd) => pool.get(cwd),
      approvals: this.approvals,
      home: resolveHomeDir(this.runtime.config),
      onStatus: (chat) => this.summaries.chat(chat),
      onRemove: (id) => this.summaries.chatRemoved(id),
      pictures: this.pictures(),
      finder: new CapabilityFinder({
        catalog: () => currentCatalog(this.configDir),
        installed: () =>
          this.storeOf()
            .installed()
            .map((i) => i.id),
      }),
      limits: () => limitsOf(this.runtime),
      onLimit: (limit) => this.summaries.limit(limit),
      onTurn: (turn) => {
        if (!this.runtime.config.chat.autoAdd) return; // off: nothing is kept
        this.work().note(turn);
        // An MCP tool is `mcp__<server>__<tool>`: a call counts as a use of the Store item that added the server.
        for (const tool of turn.tools) {
          const server = /^mcp__(.+?)__/.exec(tool)?.[1];
          if (server === undefined) continue;
          const id = this.storeOf().serverItem(server);
          if (id !== undefined) markUsed(this.runtime.storage, id);
        }
      },
    });
    return this.engine;
  }

  /** EV-003: Harness² for one request; an applied change is used by this server at once. */
  private harnessFor(principal: Principal): Harness {
    return {
      runtime: this.runtime,
      globalDir: this.configDir,
      runtimeFor: this.harnessRuntime,
      reload: () => void this.reloadSettings(),
      actor: principal.user.id,
    };
  }

  private reloadSettings(): UasConfig {
    const config = loadConfig({ globalDir: this.configDir, cwd: this.runtime.cwd });
    this.runtime.reloadProviders(config);
    this.pool?.reloadProviders();
    this.engine?.forgetModels();
    return config;
  }

  /** The base URL once listening (e.g. `http://127.0.0.1:5123`). */
  baseUrl(port?: number): string {
    const p = port ?? (this.server.address() as AddressInfo | null)?.port ?? this.port;
    return `http://${this.host}:${p}`;
  }

  /**
   * Who is calling. Local mode: the one key (or none, on loopback) = full
   * access. Server mode: the server key = bootstrap admin, else a user's own
   * API key or SSO login token. Unknown → undefined (401).
   */
  private principalFor(req: IncomingMessage): Principal | undefined {
    if (this.apiKey === undefined && this.identity === undefined) return { user: LOCAL_ADMIN, via: 'bootstrap' };
    const header = req.headers['authorization'] ?? '';
    if (this.apiKey !== undefined) {
      const given = Buffer.from(header);
      const expected = Buffer.from(`Bearer ${this.apiKey}`);
      if (given.length === expected.length && timingSafeEqual(given, expected)) {
        return { user: this.identity !== undefined ? BOOTSTRAP_ADMIN : LOCAL_ADMIN, via: 'bootstrap' };
      }
    }
    if (this.identity === undefined || !header.startsWith('Bearer ')) return undefined;
    return this.identity.authenticate(header.slice(7));
  }

  /** The phone acts for the owner, with its own pass only. */
  private phoneOwner(req: IncomingMessage): Principal | undefined {
    return this.phone?.knows(req.headers.authorization) === true ? { user: LOCAL_ADMIN, via: 'bootstrap' } : undefined;
  }

  /** The runtime for a task: the workspace's own project when it has one (shared projects). */
  private runtimeFor(workspaceId: string | undefined): UasRuntime {
    if (workspaceId === undefined || this.workspaceRuntime === undefined) return this.runtime;
    const ws = this.identity?.workspace(workspaceId);
    return ws?.projectDir !== undefined ? this.workspaceRuntime(ws) : this.runtime;
  }

  /** Collaborative sessions (SG-006): who may read or continue a session. Local mode: everyone. */
  private canUseSession(principal: Principal, metadata: Record<string, unknown> | undefined): boolean {
    if (this.identity === undefined || principal.via === 'bootstrap') return true;
    return this.identity.canAccessSession(principal.user, metadata as SessionAccess | undefined);
  }

  /** A task is visible to whoever may use its session; a task with no session yet, to who started it. */
  private canUseTask(principal: Principal, task: ActiveTask): boolean {
    if (this.identity === undefined || principal.via === 'bootstrap') return true;
    if (task.sessionId === undefined) return task.actor === principal.user.id;
    return this.canUseSession(principal, this.runtime.sessions.getSession(task.sessionId)?.metadata);
  }

  /** SSO: GET /auth/login (redirect to the IdP) and GET /auth/callback (back from it). */
  private async handleSso(req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<void> {
    if (this.oidc === undefined || this.identity === undefined) {
      return sendJson(res, 404, { error: 'SSO is not configured on this server' });
    }
    const now = Date.now();
    for (const [state, p] of this.pendingLogins) if (p.expires < now) this.pendingLogins.delete(state);
    if (path === '/auth/login') {
      try {
        const { url: target, pending } = await this.oidc.client.start();
        this.pendingLogins.set(pending.state, { pending, expires: now + LOGIN_TTL_MS });
        const cookie = ssoCookie(pending.state, oidcCookie(this.oidc.client.https));
        res.writeHead(302, { location: target, 'set-cookie': cookie });
        res.end();
      } catch (err) {
        this.ssoFailed(req, res, 502, err); // the provider does not answer
      }
      return;
    }
    const state = url.searchParams.get('state') ?? '';
    const code = url.searchParams.get('code') ?? '';
    const entry = hasSsoCookie(req, state) ? this.pendingLogins.get(state) : undefined;
    if (entry !== undefined) this.pendingLogins.delete(state);
    if (entry === undefined)
      return refuseSso(req, res, 400, 'expired', 'Unknown or expired login; start again at /auth/login');
    const { client, orgId } = this.oidc;
    const used = ssoCookie(state, oidcCookie(client.https), 0);
    return this.finishSso(req, res, this.identity, orgId, used, async () => {
      // The person pressed "Deny", or the provider refused: it sends `error` in place of a code.
      if (code === '') throw new Error((url.searchParams.get('error') ?? 'no code').slice(0, 200));
      const claims = await client.finish(code, entry.pending);
      return {
        who: {
          issuer: claims.iss,
          subject: claims.sub,
          ...(typeof claims.name === 'string' ? { name: claims.name } : {}),
          ...(typeof claims.email === 'string' ? { email: claims.email } : {}),
        },
        role: client.roleFor(claims),
      };
    });
  }

  /**
   * SSO over SAML: GET /auth/saml/login (redirect to the IdP), POST /auth/saml/acs
   * (the IdP's signed response, sent by the browser), GET /auth/saml/metadata (SP
   * metadata for the IdP admin).
   */
  private async handleSaml(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (this.saml === undefined || this.identity === undefined) {
      return sendJson(res, 404, { error: 'SAML is not configured on this server' });
    }
    const { sso, orgId } = this.saml;
    if (path === '/auth/saml/metadata') {
      res.writeHead(200, { 'content-type': 'application/samlmetadata+xml' });
      res.end(sso.metadata());
      return;
    }
    if (path === '/auth/saml/login') {
      const relay = randomBytes(16).toString('base64url');
      const target = await sso.start(relay);
      res.writeHead(302, { location: target, 'set-cookie': ssoCookie(relay, samlCookie(sso.https)) });
      res.end();
      return;
    }
    const form = Object.fromEntries(new URLSearchParams((await readBody(req)).toString('utf8')));
    const relay = form['RelayState'] ?? '';
    if (!hasSsoCookie(req, relay) || form['SAMLResponse'] === undefined)
      return refuseSso(req, res, 400, 'expired', 'Unknown or expired login; start again at /auth/saml/login');
    return this.finishSso(req, res, this.identity, orgId, ssoCookie(relay, samlCookie(sso.https), 0), async () => {
      const who = await sso.finish(form);
      return { who, role: sso.roleFor(who.groups) };
    });
  }

  private ssoFailed(req: IncomingMessage, res: ServerResponse, status: number, err: unknown): void {
    this.runtime.audit.record({ action: 'login', target: 'sso', outcome: 'failed', context: { error: String(err) } });
    const why = err instanceof Error ? err.message : String(err);
    refuseSso(req, res, status, 'failed', `SSO sign-in failed: ${why}`);
  }

  /** Both SSO protocols end here: verified identity → UAS user → login token → dashboard. */
  private async finishSso(
    req: IncomingMessage,
    res: ServerResponse,
    identity: IdentityStore,
    orgId: string,
    usedCookie: string,
    verify: () => Promise<{ who: { issuer: string; subject: string; name?: string; email?: string }; role: Role }>
  ): Promise<void> {
    let token: string;
    try {
      const { who, role } = await verify();
      const user = identity.ssoUser(who, orgId, role);
      if (user.disabled) return refuseSso(req, res, 403, 'disabled', 'This account is disabled');
      token = identity.createLogin(user.id);
    } catch (err) {
      return this.ssoFailed(req, res, 401, err);
    }
    // The fragment never reaches a server log; the dashboard reads it like the local key.
    res.writeHead(302, { location: `/#token=${encodeURIComponent(token)}`, 'set-cookie': usedCookie });
    res.end();
  }

  /**
   * Browser-attack guard. Without a key, the `Host` must be loopback (stops DNS
   * rebinding). A browser `Origin` must be this same host or loopback (stops a
   * web page posting to the API). A POST must be JSON, so a cross-site page
   * cannot send it without a CORS preflight, which this server never grants.
   */
  private refuseBrowserAttack(req: IncomingMessage, method: string, phone: boolean): HttpError | undefined {
    const host = req.headers.host ?? '';
    // The phone always needs its pass.
    if (!phone && this.apiKey === undefined && this.identity === undefined && !LOOPBACK.has(hostnameOf(host))) {
      return new HttpError(403, `Host "${host}" is not allowed`);
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let originUrl: URL | undefined;
      try {
        originUrl = new URL(origin);
      } catch {
        originUrl = undefined;
      }
      if (originUrl === undefined || (originUrl.host !== host && !LOOPBACK.has(originUrl.hostname))) {
        return new HttpError(403, `Origin "${origin}" is not allowed`);
      }
    }
    if (method === 'POST' && !(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
      return new HttpError(415, 'POST bodies must be application/json');
    }
    return undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse, phone: boolean): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    // The IdP's response is a cross-site form POST by design, so the Origin/JSON guard
    // cannot apply; the XML signature, the request id, and the login cookie protect it.
    if (path === '/auth/saml/acs' && method === 'POST') return this.handleSaml(req, res, path);

    const refused = this.refuseBrowserAttack(req, method, phone);
    if (refused !== undefined) return sendJson(res, refused.status, { error: refused.message });

    if (this.stopping) return sendJson(res, 503, { error: 'UAS is stopping. Try again.' });
    if (path === '/health') {
      const nonce = req.headers['x-uas-challenge'];
      if (this.apiKey && typeof nonce === 'string' && /^[a-f0-9]{48}$/.test(nonce)) {
        const value = 'uas:' + nonce + ':' + process.pid + ':' + req.socket.localPort;
        res.setHeader('x-uas-proof', createHmac('sha256', this.apiKey).update(value).digest('hex'));
      }
      return sendJson(res, 200, { status: 'ok', uptime: process.uptime() });
    }
    // Which sign-in buttons the dashboard shows. Public: the caller has no credential yet.
    if (path === '/auth/methods' && method === 'GET') {
      const on = { saml: this.saml, oidc: this.oidc };
      const methods = this.identity === undefined ? [] : (['saml', 'oidc'] as const).filter((m) => on[m] !== undefined);
      return sendJson(res, 200, { methods });
    }
    if ((path === '/auth/login' || path === '/auth/callback') && method === 'GET') {
      return this.handleSso(req, res, path, url);
    }
    if ((path === '/auth/saml/login' || path === '/auth/saml/metadata') && method === 'GET') {
      return this.handleSaml(req, res, path);
    }
    // Only the API needs a credential: the dashboard files hold no data, and a
    // browser cannot send a header when it opens the dashboard page.
    if (!path.startsWith('/api/')) {
      if (this.staticDir !== undefined && method === 'GET' && this.serveStatic(res, path)) return;
      return sendJson(res, 404, { error: `Not found: ${method} ${path}` });
    }

    const principal = phone ? this.phoneOwner(req) : this.principalFor(req);
    if (principal === undefined) return sendJson(res, 401, { error: 'Unauthorized' });
    if (phone && !phoneMay(method, path)) return sendJson(res, 403, { error: 'Do this on the computer.' });
    // SG-018: every route needs a permission the caller's role grants.
    const needed = requiredPermission(method, path);
    if (!can(principal.user.role, needed)) {
      this.runtime.audit.record({
        actor: principal.user.id,
        action: 'access.denied',
        target: `${method} ${path}`,
        outcome: 'denied',
        context: { role: principal.user.role, needed },
      });
      return sendJson(res, 403, { error: `Your role (${principal.user.role}) cannot ${needed} here` });
    }

    // Sign out: ends an SSO login. An API key stays valid until an admin revokes it.
    if (path === '/api/v1/logout' && method === 'POST') {
      this.identity?.revokeLogin((req.headers['authorization'] ?? '').slice('Bearer '.length));
      return sendJson(res, 200, { ok: true });
    }

    // IF-005: worker pool + task queue (RBAC `run`; a worker acts only for the user who registered it).
    // IF-014: tenant-scoped models on the shared model server; admins manage only their own org.
    if (path.startsWith('/api/v1/tenant/') || path.startsWith('/api/v1/admin/tenants/')) {
      const reply = await tenantRoute(
        method,
        path,
        principal.user,
        () => readJsonBody(req),
        this.tenants,
        this.forwardModel
      );
      if (reply) return sendJson(res, reply.status, reply.body);
    }

    if (path === '/api/v1/workers' || path.startsWith('/api/v1/workers/')) {
      const reply = await workerRoute(method, path, principal.user.id, () => readJsonBody(req), this.workers);
      return reply
        ? sendJson(res, reply.status, reply.body)
        : sendJson(res, 404, { error: `Not found: ${method} ${path}` });
    }

    if (path === '/api/v1/me' || path === '/api/v1/org/policy' || path.startsWith('/api/v1/admin/')) {
      const ctx: AdminContext = {
        runtime: this.runtime,
        principal,
        ...(this.identity !== undefined ? { identity: this.identity } : {}),
        body: () => readJsonBody(req),
      };
      const reply = (await adminRoute(method, path, url, ctx)) ?? (await this.extraAdmin(method, path, url, ctx));
      if (reply?.raw !== undefined) {
        res.writeHead(reply.status, { 'content-type': reply.raw.type, 'content-length': reply.raw.data.length });
        res.end(reply.raw.data);
        return;
      }
      if (reply !== undefined) return sendJson(res, reply.status, reply.body);
      return sendJson(res, 404, { error: `Not found: ${method} ${path}` });
    }

    // CC-010: the API explorer's list, with what this caller's role may call.
    if (path === '/api/v1/events' && method === 'GET') {
      if (!this.apiKey || principal.via !== 'bootstrap') return sendJson(res, 403, { error: 'Owner key required' });
      return this.summaries.listen(res);
    }
    if ((path === '/api/v1/health' && method === 'GET') || (path === '/api/v1/service/stop' && method === 'POST')) {
      if (!this.apiKey || principal.via !== 'bootstrap') return sendJson(res, 403, { error: 'Owner key required' });
      const force = method === 'POST' && (await readJsonBody(req))['force'] === true;
      const activeTasks = this.activeTasks();
      if (method === 'GET')
        return sendJson(res, 200, {
          status: 'ok',
          pid: process.pid,
          version: UAS_VERSION,
          serverMode: !!this.identity,
          activeTasks,
        });
      if (!this.stopService) return sendJson(res, 409, { error: 'Service control unavailable' });
      if (activeTasks && !force) return sendJson(res, 409, { activeTasks });
      this.stopping = true;
      sendJson(res, 200, { stopping: true });
      this.stopService();
      return;
    }

    if (path === '/api/v1/routes' && method === 'GET') {
      const routes = API_ROUTES.map((r) => {
        const permission = requiredPermission(r.method, r.path.split('?')[0]!);
        return { ...r, permission, allowed: can(principal.user.role, permission) };
      });
      return sendJson(res, 200, { routes });
    }

    if (path === '/api/v1/status') {
      return sendJson(res, 200, {
        cwd: this.runtime.cwd,
        providers: this.runtime.listProviders(),
        sessions: this.runtime.sessions.listSessions().length,
        tasks: this.runtime.tasks.listTasks().length,
        activeTasks: [...this.tasks.values()].filter((t) => !t.done).length,
      });
    }

    // Setup is for the owner. A company user who signs in never sees it.
    if (path === '/api/v1/setup' && method === 'GET')
      return sendJson(res, 200, { done: principal.via !== 'bootstrap' || !firstRun(this.configDir, true) });
    if (path === '/api/v1/setup/options' && method === 'GET') {
      try {
        return sendJson(res, 200, await setupOptions(this.runtime, this.subscriptions));
      } catch {
        return sendJson(res, 500, { error: 'setup' });
      }
    }
    if (path === '/api/v1/setup/models' && method === 'GET') {
      try {
        const provider = url.searchParams.get('provider');
        return sendJson(res, 200, { models: await setupModels(this.runtime, this.subscriptions, provider) });
      } catch {
        return sendJson(res, 400, { error: 'setup' });
      }
    }
    if (path === '/api/v1/setup' && method === 'POST') {
      try {
        await finishSetup(this.configDir, this.runtime, this.subscriptions, await readJsonBody(req), () =>
          this.reloadSettings()
        );
        return sendJson(res, 200, { done: true });
      } catch {
        return sendJson(res, 400, { error: 'setup' });
      }
    }
    if (path === '/api/v1/providers' && method === 'GET') {
      const providers = this.runtime.listProviders();
      // Providers whose endpoint is off this machine (an unknown endpoint counts as remote).
      const remote = providers.filter((id) => {
        const url = providerEndpoint(this.runtime.config, id);
        return url === undefined || !isLocalDestination(url);
      });
      const configured = this.runtime.config.providers as Record<string, Record<string, unknown> | undefined>;
      const details = await Promise.all(
        providers.map(async (id) => {
          const endpoint = providerEndpoint(this.runtime.config, id);
          const reachable = await isReachable(endpoint);
          // A hosted provider is only registered when it has a key.
          const auth =
            id === 'ollama' || (!remote.includes(id) && providerKey(this.runtime.config, id) === undefined)
              ? 'no key needed'
              : typeof configured[id]?.['apiKey'] === 'string' && typeof configured[id]?.['apiKeyEnv'] !== 'string'
                ? 'key set (config)'
                : 'key set (environment)';
          return {
            id,
            ...(typeof configured[id]?.['name'] === 'string' ? { name: configured[id]['name'] } : {}),
            curated: Array.isArray(configured[id]?.['models']),
            remote: remote.includes(id),
            auth,
            ...(endpoint !== undefined ? { endpoint } : {}),
            ...(reachable !== undefined ? { reachable } : {}),
          };
        })
      );
      // An Ollama on this computer can offer models that run in its cloud. All providers are local here: the list is quick.
      const cloud = remote.length > 0 ? [] : (await this.runtime.listModels()).filter((m) => m.remote);
      return sendJson(res, 200, { providers, remote: cloud.length > 0 ? ['ollama'] : remote, details });
    }
    if (path === '/api/v1/providers/test' && method === 'POST') {
      const parsed = ProviderTestInputSchema.safeParse(await readJsonBody(req));
      if (!parsed.success) return sendJson(res, 400, { error: zodMessage(parsed.error) });
      try {
        const models = await discoverProviderModels(parsed.data, {
          configDir: this.configDir,
          cwd: this.runtime.cwd,
        });
        return sendJson(res, 200, { models });
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
    }
    if (path === '/api/v1/providers' && method === 'POST') {
      const parsed = ProviderSaveInputSchema.safeParse(await readJsonBody(req));
      if (!parsed.success) return sendJson(res, 400, { error: zodMessage(parsed.error) });
      try {
        const saved = saveProviderModels(parsed.data, { configDir: this.configDir, cwd: this.runtime.cwd });
        this.runtime.reloadProviders(saved.config);
        return sendJson(res, 200, {
          ok: true,
          providerId: saved.providerId,
          models: saved.models,
          restartRequired: false,
        });
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
    }
    if (path === '/api/v1/providers' && method === 'DELETE') {
      const parsed = ProviderRemoveInputSchema.safeParse(await readJsonBody(req));
      if (!parsed.success) return sendJson(res, 400, { error: zodMessage(parsed.error) });
      try {
        const removed = removeProviderModel(parsed.data, {
          configDir: this.configDir,
          cwd: this.runtime.cwd,
          activeRouting: this.runtime.config,
        });
        this.runtime.reloadProviders(removed.config);
        return sendJson(res, 200, { ok: true, providerId: removed.providerId, models: removed.models });
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
    }

    if (path === '/api/v1/hardware') {
      // Loaded models describe this machine only when Ollama runs here.
      const ollama = this.runtime.listProviders().includes('ollama')
        ? providerEndpoint(this.runtime.config, 'ollama')
        : undefined;
      const local = ollama !== undefined && isLocalDestination(ollama);
      return sendJson(res, 200, await detectHardware(local ? { ollamaUrl: ollama } : {}));
    }

    if (path === '/api/v1/resources') {
      // Live CPU and memory, sampled now. The hardware route is a slow detection; this is cheap.
      return sendJson(res, 200, this.runtime.modelHub.resources());
    }

    if (path === '/api/v1/doctor' && method === 'GET') {
      // `?mcp=1` also starts each MCP server once. That can take some seconds.
      const mcp = url.searchParams.get('mcp') === '1';
      return sendJson(res, 200, {
        checks: await runDoctorChecks(this.runtime.config, this.runtime.cwd, { globalDir: this.configDir, mcp }),
      });
    }

    // The app shows the question first. This is the user's yes.
    if (path === '/api/v1/doctor/fix' && method === 'POST') {
      if (principal.via !== 'bootstrap') return sendJson(res, 403, { error: 'Owner key required' });
      const { fix } = await readJsonBody(req);
      try {
        await runDoctorFix(typeof fix === 'string' ? fix : '', this.runtime.config, this.runtime.cwd, this.configDir);
        await this.reloadContent();
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        if (!(err instanceof PlainError)) throw err;
        return sendJson(res, 409, err.body());
      }
    }

    // The app met an error that has no plain message yet. Only its kind is kept.
    if (path === '/api/v1/errors' && method === 'POST') {
      const { errorClass, code, step } = await readJsonBody(req);
      countUnmatched({ errorClass, code, step });
      return sendJson(res, 200, { ok: true });
    }

    if (path === '/api/v1/cost') {
      return sendJson(res, 200, { ...this.runtime.usage(), plans: limitsOf(this.runtime) });
    }

    if (path === '/api/v1/approvals' && method === 'GET') {
      return sendJson(res, 200, { approvals: this.approvals?.list() ?? [] });
    }

    const approvalMatch = path.match(/^\/api\/v1\/approvals\/([^/]+)$/);
    if (approvalMatch && method === 'POST') {
      const body = await readJsonBody(req);
      const decision = body['decision'];
      if (decision !== 'approve' && decision !== 'deny' && decision !== 'stop') {
        return sendJson(res, 400, { error: '`decision` must be approve, deny, or stop' });
      }
      const done = this.approvals?.decide(decodeURIComponent(approvalMatch[1]!), decision as ApprovalDecision) ?? false;
      return done
        ? sendJson(res, 200, { ok: true })
        : sendJson(res, 404, { error: 'No such approval (already decided or timed out)' });
    }

    if (path === '/api/v1/models') {
      const listed = await this.runtime.listModels();
      const engine = principal.via === 'bootstrap' ? this.chats() : undefined;
      const models = engine === undefined ? listed : listed.map((m) => ({ ...m, ...engine.pictureState(m) }));
      // CC-023: the config's price table (USD per 1M tokens) for the Models page.
      // The reasons can name folders of this computer: only the owner reads them.
      const problems = principal.via === 'bootstrap' ? this.runtime.listProblems() : {};
      return sendJson(res, 200, { models, prices: this.runtime.config.prices, problems });
    }

    if (path === '/api/v1/models/chat' && method === 'POST') {
      if (principal.via !== 'bootstrap') return sendJson(res, 403, { error: 'Only the owner can lend a model.' });
      const asked = LendSchema.safeParse(await readJsonBody(req, MAX_LEND_BYTES));
      if (!asked.success) return sendJson(res, 400, { error: zodMessage(asked.error) });
      return lend(res, this.runtime.engine, asked.data);
    }

    if (path === '/api/v1/models/hub') {
      return sendJson(res, 200, { ...(await this.runtime.modelHub.overview()), lowEnd: this.runtime.lowEnd });
    }
    if (path === '/api/v1/models/ollama/pull' && method === 'POST') {
      const body = await readJsonBody(req);
      const model = body['model'];
      if (typeof model !== 'string' || !/^\S{1,512}$/.test(model)) {
        return sendJson(res, 400, { error: '`model` must be one Ollama model id' });
      }
      return sendJson(res, 202, this.ollamaPulls.start(model));
    }
    if (path === '/api/v1/models/ollama/pull' && method === 'GET') {
      const model = url.searchParams.get('model');
      if (model === null || model === '') return sendJson(res, 400, { error: '`model` is required' });
      return sendJson(res, 200, this.ollamaPulls.status(model));
    }

    if (path === '/api/v1/plugins') {
      return sendJson(res, 200, { plugins: await this.runtime.plugins.load() });
    }

    // CC-011: marketplace (browse, import, publish).
    if (path === '/api/v1/capabilities' || path.startsWith('/api/v1/capabilities/')) {
      const reply = await capabilityRoute(
        method,
        path,
        url,
        this.runtime,
        () => readJsonBody(req),
        () => this.reloadContent()
      );
      return reply
        ? sendJson(res, reply.status, reply.body)
        : sendJson(res, 404, { error: `Not found: ${method} ${path}` });
    }

    if (path === '/api/v1/chats' || path.startsWith('/api/v1/chats/')) {
      if (principal.via !== 'bootstrap') return sendJson(res, 403, { error: 'Only the owner can use chats here.' });
      if (this.stopping) return sendJson(res, 503, { error: 'UAS is stopping. Try again.' });
      const engine = this.chats();
      const reply =
        engine && (await chatRoute(method, path, url, engine, this.runtime.cwd, res, (max) => readJsonBody(req, max)));
      if (reply === 'sent') return;
      return reply
        ? sendJson(res, reply.status, reply.body)
        : sendJson(res, 404, { error: `Not found: ${method} ${path}` });
    }

    if (path === '/api/v1/schedules' || path.startsWith('/api/v1/schedules/')) {
      if (principal.via !== 'bootstrap') return sendJson(res, 403, { error: 'Only the owner can use chats here.' });
      if (this.stopping) return sendJson(res, 503, { error: 'UAS is stopping. Try again.' });
      const reply = await scheduleRoute(method, path, this.schedules, () => readJsonBody(req));
      return reply
        ? sendJson(res, reply.status, reply.body)
        : sendJson(res, 404, { error: `Not found: ${method} ${path}` });
    }

    // UAS itself. Not on a company server: its admin updates that.
    if (path === '/api/v1/update' || (path === '/api/v1/update/check' && method === 'POST')) {
      const here = principal.via === 'bootstrap' && this.identity === undefined && this.stopService !== undefined;
      // Settings asks this for everybody: "no button" is an answer, not an error.
      if (!here && method === 'GET')
        return sendJson(res, 200, { kind: 'none', version: UAS_VERSION, pid: 0, phase: 'idle' });
      if (!here) return sendJson(res, 403, { error: 'Update UAS on its own computer.' });
      if (path === '/api/v1/update/check') return sendJson(res, 200, await this.update.check());
      return sendJson(res, 200, await (method === 'POST' ? this.update.start() : this.update.info()));
    }

    if (path.startsWith('/api/v1/store/')) {
      const owner = principal.via === 'bootstrap';
      const body = (): ReturnType<typeof readJsonBody> => readJsonBody(req);
      const reply = await storeRoute(method, path, this.storeOf(), this.runtime.cwd, owner, body, res);
      if (reply === 'sent') return;
      return reply
        ? sendJson(res, reply.status, reply.body)
        : sendJson(res, 404, { error: `Not found: ${method} ${path}` });
    }

    if (path === '/api/v1/compat') {
      const m = this.runtime.compat.matrix();
      return sendJson(res, 200, {
        runtime: m.runtime,
        models: m.models,
        editors: m.editors,
        matrix: m.rows,
        gaps: this.runtime.compat.gaps(),
        summary: this.runtime.compat.summary(),
      });
    }

    // ECC control pane parity: the work items of `uas work` (admins only: one shared list).
    if (path === '/api/v1/work-items' && method === 'GET') {
      return sendJson(res, 200, { workItems: new WorkItems(this.runtime.storage).list() });
    }

    // EV-001: eval runs. Starting one checks the scenarios and judges first, then runs in the background.
    if (path === '/api/v1/eval/runs' && method === 'GET') {
      return sendJson(res, 200, { runs: listEvalRuns(this.runtime.storage) });
    }
    if (path === '/api/v1/eval/runs' && method === 'POST') {
      const body = await readJsonBody(req);
      const model = body['model'];
      const judge = typeof body['judge'] === 'string' && body['judge'] !== '' ? body['judge'] : undefined;
      const names = Array.isArray(body['scenarios']) ? body['scenarios'].filter((n) => typeof n === 'string') : [];
      if (typeof model !== 'string' || model === '') return sendJson(res, 400, { error: '`model` is required' });
      let scenarios;
      try {
        scenarios = loadScenarios(join(this.runtime.cwd, 'evals'), names);
        checkJudges(scenarios, model, judge);
      } catch (err) {
        return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      const id = newEvalId();
      void runEval(this.runtime, scenarios, { model, judge, id }).catch(() => undefined);
      return sendJson(res, 202, { id });
    }
    const evalMatch = path.match(/^\/api\/v1\/eval\/runs\/([^/]+)$/);
    if (evalMatch && method === 'GET') {
      const run = getEvalRun(this.runtime.storage, decodeURIComponent(evalMatch[1]!));
      return run ? sendJson(res, 200, { run }) : sendJson(res, 404, { error: 'Eval run not found' });
    }
    // EV-002: the same scenarios on several models, ranked.
    if (path === '/api/v1/eval/benchmarks' && method === 'GET') {
      return sendJson(res, 200, { runs: listBenchRuns(this.runtime.storage) });
    }
    if (path === '/api/v1/eval/benchmarks' && method === 'POST') {
      const body = await readJsonBody(req);
      const strings = (v: unknown): string[] =>
        Array.isArray(v) ? v.filter((n): n is string => typeof n === 'string' && n !== '') : [];
      const models = strings(body['models']);
      const judge = typeof body['judge'] === 'string' && body['judge'] !== '' ? body['judge'] : undefined;
      if (models.length === 0) return sendJson(res, 400, { error: '`models` is required: a list of model ids' });
      let scenarios;
      try {
        scenarios = loadScenarios(join(this.runtime.cwd, 'evals'), strings(body['scenarios']));
        for (const model of models) checkJudges(scenarios, model, judge);
      } catch (err) {
        return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      const id = newBenchId();
      void runBenchmark(this.runtime, scenarios, { models, judge, id }).catch(() => undefined);
      return sendJson(res, 202, { id });
    }
    const benchMatch = path.match(/^\/api\/v1\/eval\/benchmarks\/([^/]+)$/);
    if (benchMatch && method === 'GET') {
      const run = getBenchRun(this.runtime.storage, decodeURIComponent(benchMatch[1]!));
      return run ? sendJson(res, 200, { run }) : sendJson(res, 404, { error: 'Benchmark not found' });
    }
    // EV-003: Harness² proposals. Writes are admin (the eval rule); a person starts every step.
    if (path === '/api/v1/eval/harness/proposals' && method === 'GET') {
      return sendJson(res, 200, { proposals: listProposals(this.runtime.storage) });
    }
    if (path === '/api/v1/eval/harness/proposals' && method === 'POST') {
      const model = (await readJsonBody(req))['model'];
      const picked = typeof model === 'string' && model.trim() !== '' ? model.trim() : undefined;
      return sendJson(res, 200, await propose(this.harnessFor(principal), picked));
    }
    const harnessMatch = path.match(/^\/api\/v1\/eval\/harness\/proposals\/([^/]+)\/(test|approve|reject|rollback)$/);
    if (harnessMatch && method === 'POST') {
      const h = this.harnessFor(principal);
      const id = decodeURIComponent(harnessMatch[1]!);
      try {
        if (harnessMatch[2] === 'test') {
          void startTest(h, id); // runs in the background; the proposal says when it is done
          return sendJson(res, 202, { proposal: getProposal(this.runtime.storage, id) });
        }
        if (harnessMatch[2] === 'approve') {
          const { proposal, verified } = approve(h, id);
          void verified; // the evals once more, then a rollback when they got worse
          return sendJson(res, 200, { proposal });
        }
        return sendJson(res, 200, { proposal: harnessMatch[2] === 'reject' ? reject(h, id) : rollback(h, id) });
      } catch (err) {
        if (err instanceof HarnessError) return sendJson(res, err.status, { error: err.message });
        throw err;
      }
    }

    if (path === '/api/v1/sessions' && method === 'GET') {
      const sessions = this.runtime.sessions
        .listSessions()
        .filter((s) => this.canUseSession(principal, s.metadata))
        .map((s) => ({
          id: s.id,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          model: s.model,
          messageCount: s.messages.length,
          ...titleOf(s.messages),
          ...(s.metadata?.['owner'] !== undefined ? { owner: s.metadata['owner'] } : {}),
          ...(s.metadata?.['workspaceId'] !== undefined ? { workspaceId: s.metadata['workspaceId'] } : {}),
        }));
      return sendJson(res, 200, { sessions });
    }

    const sessionMatch = path.match(/^\/api\/v1\/sessions\/([^/]+)$/);
    if (sessionMatch && method === 'GET') {
      const session = this.runtime.sessions.getSession(decodeURIComponent(sessionMatch[1]!));
      // Someone else's session reads as missing (no hint that it exists).
      if (session === undefined || !this.canUseSession(principal, session.metadata)) {
        return sendJson(res, 404, { error: 'Session not found' });
      }
      return sendJson(res, 200, { session });
    }

    if (path === '/api/v1/tasks' && method === 'POST') {
      const body = await readJsonBody(req);
      const task = typeof body['task'] === 'string' ? (body['task'] as string) : '';
      if (task === '') return sendJson(res, 400, { error: '`task` is required' });
      const model = typeof body['model'] === 'string' ? (body['model'] as string) : undefined;
      let sessionId = typeof body['sessionId'] === 'string' ? (body['sessionId'] as string) : undefined;
      const agent = typeof body['agent'] === 'string' && body['agent'] !== '' ? (body['agent'] as string) : undefined;
      const workspaceId =
        typeof body['workspaceId'] === 'string' && body['workspaceId'] !== '' ? body['workspaceId'] : undefined;
      if (agent !== undefined && this.runtime.agents.get(agent) === undefined) {
        return sendJson(res, 400, { error: `Unknown agent "${agent}"` });
      }
      if (this.identity !== undefined && principal.via !== 'bootstrap') {
        // Server mode: continue only a session you may use; run in a workspace only with a role that may run there.
        if (sessionId !== undefined) {
          const prior = this.runtime.sessions.getSession(sessionId);
          if (prior === undefined || !this.canUseSession(principal, prior.metadata)) {
            return sendJson(res, 404, { error: 'Session not found' });
          }
        }
        if (workspaceId !== undefined) {
          const role = this.identity.workspaceRole(principal.user, workspaceId);
          if (role === undefined || !can(role, 'run')) {
            return sendJson(res, 403, { error: `You cannot run tasks in workspace "${workspaceId}"` });
          }
        }
        // A new session is owned by the caller and shared with the workspace's members.
        sessionId ??= this.runtime.sessions.createSession({
          ...(model !== undefined ? { model } : {}),
          metadata: { owner: principal.user.id, ...(workspaceId !== undefined ? { workspaceId } : {}) },
        }).id;
      }
      const sessionWorkspace =
        sessionId !== undefined ? this.runtime.sessions.getSession(sessionId)?.metadata?.['workspaceId'] : undefined;
      if (this.stopping) return sendJson(res, 503, { error: 'UAS is stopping. Try again.' });
      const active = this.startTask(task, model, sessionId, agent, {
        actor: principal.user.id,
        tenant: principal.user.orgId,
        role: principal.user.role,
        runtime: this.runtimeFor(workspaceId ?? (typeof sessionWorkspace === 'string' ? sessionWorkspace : undefined)),
      });
      return sendJson(res, 202, {
        taskId: active.id,
        stream: `/api/v1/tasks/${active.id}/stream`,
        ...(sessionId !== undefined ? { sessionId } : {}),
      });
    }

    // CC-021: the server's tasks, running and finished in the last 10 minutes, newest
    // first; blocked = a tool call waits for approval. Server mode: only tasks of sessions you may use.
    if (path === '/api/v1/tasks' && method === 'GET') {
      const waiting = new Set((this.approvals?.list() ?? []).map((a) => a.taskId));
      const tasks = [...this.tasks.values()]
        .filter((t) => this.canUseTask(principal, t))
        .sort((a, b) => b.startedAt - a.startedAt)
        .map((t) => ({
          id: t.id,
          task: t.task,
          ...(t.agent !== undefined ? { agent: t.agent } : {}),
          ...(t.sessionId !== undefined ? { sessionId: t.sessionId } : {}),
          state: !t.done
            ? waiting.has(t.id)
              ? 'blocked'
              : 'running'
            : t.ok === true
              ? 'done'
              : t.stopReason === 'cancelled'
                ? 'stopped'
                : 'failed',
          iteration: t.iteration,
          startedAt: t.startedAt,
        }));
      return sendJson(res, 200, { tasks });
    }

    // CC-022: the dashboard's "Stop session". A task that waits for approval is stopped
    // through its approval, so the approval closes too; a running task is cancelled.
    const stopMatch = path.match(/^\/api\/v1\/tasks\/([^/]+)\/stop$/);
    if (stopMatch && method === 'POST') {
      const task = this.tasks.get(decodeURIComponent(stopMatch[1]!));
      if (task === undefined || !this.canUseTask(principal, task)) {
        return sendJson(res, 404, { error: 'Task not found' });
      }
      if (!task.done) {
        const waiting = (this.approvals?.list() ?? []).filter((a) => a.taskId === task.id);
        for (const a of waiting) this.approvals?.decide(a.id, 'stop');
        if (waiting.length === 0) task.abort.abort();
      }
      return sendJson(res, 200, { id: task.id, stopping: !task.done });
    }

    const streamMatch = path.match(/^\/api\/v1\/tasks\/([^/]+)\/stream$/);
    if (streamMatch && method === 'GET') {
      return this.streamTask(res, decodeURIComponent(streamMatch[1]!));
    }

    if (path === '/api/v1/memory' && method === 'GET') {
      const query = url.searchParams.get('query') ?? '';
      const results = this.runtime.memory.search(query, { limit: 20 });
      // No query: the whole vault for browsing (CC-008).
      if (query.trim() === '') return sendJson(res, 200, { results, entries: this.runtime.memory.entries() });
      return sendJson(res, 200, { results });
    }

    if (path === '/api/v1/memory' && method === 'POST') {
      const input = memoryInput(await readJsonBody(req));
      try {
        const saved = this.runtime.memory.save(input);
        return sendJson(res, 201, { id: saved.memory.id });
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
    }

    const memoryMatch = path.match(/^\/api\/v1\/memory\/([^/]+)(\/supersede)?$/);
    if (memoryMatch && method === 'GET' && memoryMatch[2] === undefined) {
      try {
        return sendJson(res, 200, this.runtime.memory.read(decodeURIComponent(memoryMatch[1]!)));
      } catch {
        return sendJson(res, 404, { error: 'Memory not found' });
      }
    }
    if (memoryMatch && method === 'POST' && memoryMatch[2] !== undefined) {
      const input = memoryInput(await readJsonBody(req));
      try {
        const saved = this.runtime.memory.supersede(decodeURIComponent(memoryMatch[1]!), input);
        return sendJson(res, 201, { id: saved.memory.id });
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
    }

    // ── CC-004: saved agents ──────────────────────────────────────────────
    if (path === '/api/v1/agents' && method === 'GET') {
      return sendJson(res, 200, { agents: this.runtime.agents.list() });
    }
    if (path === '/api/v1/agents' && method === 'POST') {
      const parsed = AgentInputSchema.safeParse(await readJsonBody(req));
      if (!parsed.success) return sendJson(res, 400, { error: zodMessage(parsed.error) });
      return sendJson(res, 200, { agent: this.runtime.agents.save(parsed.data) });
    }
    const agentMatch = path.match(/^\/api\/v1\/agents\/([^/]+)$/);
    if (agentMatch && method === 'DELETE') {
      return this.runtime.agents.delete(decodeURIComponent(agentMatch[1]!))
        ? sendJson(res, 200, { ok: true })
        : sendJson(res, 404, { error: 'Agent not found' });
    }

    // ── Provider and everyday settings ────────────────────────────────────
    // An open terminal asks again and again, and the full settings look at every sign-in.
    if (path === '/api/v1/settings/fox' && method === 'GET') {
      return sendJson(res, 200, { fox: this.runtime.config.fox });
    }
    if (path === '/api/v1/settings' && method === 'GET') {
      const providers = await providerRows(this.runtime.config, {
        copilot: this.runtime.copilot,
        signedIn: (id) => this.subscriptions.signedIn(id),
      });
      return sendJson(res, 200, {
        providers,
        defaultModel: this.runtime.config.defaultModel ?? null,
        spendingLimit: this.runtime.config.spendingLimit,
        defaultMode: this.runtime.config.approvals.defaultMode,
        modes: startModes(this.runtime),
        notch: this.runtime.config.notch,
        fox: this.runtime.config.fox,
        maxParallel: this.runtime.config.agents.maxParallel,
        absolute: this.runtime.config.chat.absolute,
        autoAdd: this.runtime.config.chat.autoAdd,
        autoUse: this.runtime.config.chat.autoUse,
        autoOn: this.runtime.config.chat.autoOn,
        checks: this.runtime.config.chat.checks,
        compare: this.runtime.config.chat.compare,
        escalateModel: this.runtime.config.chat.escalateModel ?? null,
        // The links let a phone in: only this computer shows them.
        ...(this.phone !== undefined && !phone && principal.via === 'bootstrap'
          ? {
              phone: {
                on: process.env[PHONE_PASS] !== undefined,
                // The way through the site: works with nothing but the browser.
                relay: this.relay?.link ?? null,
                // The way over Tailscale: there only when Tailscale is.
                link: this.phone.link ?? null,
              },
            }
          : {}),
        pictures: {
          on: this.runtime.config.pictures.on,
          folder: this.runtime.config.pictures.folder ?? findComfy() ?? null,
          // The code opens the door of this computer: only for its owner.
          ...(this.share !== undefined && principal.via === 'bootstrap'
            ? {
                share: process.env[SHARE_PASS] !== undefined,
                code: this.share.code ?? null,
                there: this.pictures().there ? (URL.parse(process.env[SHARE_CODE]!)?.hostname ?? '?') : null,
              }
            : {}),
        },
      });
    }
    if (path === '/api/v1/settings' && method === 'POST') {
      const body = await readJsonBody(req);
      const patch: Record<string, unknown> = {};
      if ('defaultModel' in body) {
        const value = body['defaultModel'];
        if (value !== null && (typeof value !== 'string' || value.trim() === '')) {
          return sendJson(res, 400, { error: '`defaultModel` must be a model id or null' });
        }
        patch['defaultModel'] = value === null ? undefined : (value as string).trim();
      }
      if ('spendingLimit' in body) {
        const value = body['spendingLimit'];
        if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
          return sendJson(res, 400, { error: '`spendingLimit` must be a non-negative number or null' });
        }
        patch['spendingLimit'] = value === null ? {} : { perTaskUsd: value };
      }
      if ('defaultMode' in body) {
        const mode = startModes(this.runtime).find((m) => m === body['defaultMode']);
        if (mode === undefined) return sendJson(res, 400, new PlainError('msg.policyMode').body());
        patch['approvals'] = { ...this.runtime.config.approvals, defaultMode: mode };
      }
      if ('notch' in body) {
        const change = typeof body['notch'] === 'object' ? body['notch'] : {};
        const notch = NotchSchema.strict().safeParse({ ...this.runtime.config.notch, ...change });
        if (!notch.success) return sendJson(res, 400, { error: zodMessage(notch.error) });
        patch['notch'] = notch.data;
      }
      if ('fox' in body) {
        if (typeof body['fox'] !== 'boolean') return sendJson(res, 400, { error: '`fox` must be true or false' });
        patch['fox'] = body['fox'];
      }
      const chat: Record<string, unknown> = { ...this.runtime.config.chat };
      for (const key of ['absolute', 'checks', 'compare', 'autoAdd', 'autoUse', 'autoOn'] as const) {
        if (!(key in body)) continue;
        if (typeof body[key] !== 'boolean') return sendJson(res, 400, { error: `\`${key}\` must be true or false` });
        chat[key] = body[key];
      }
      if ('escalateModel' in body) {
        const value = body['escalateModel'];
        if (value !== null && (typeof value !== 'string' || value.trim() === '' || value.length > 500)) {
          return sendJson(res, 400, { error: '`escalateModel` must be a model id or null' });
        }
        if (value === null) delete chat['escalateModel'];
        else chat['escalateModel'] = value.trim();
      }
      if (['absolute', 'checks', 'compare', 'autoAdd', 'autoUse', 'autoOn', 'escalateModel'].some((key) => key in body))
        patch['chat'] = chat;
      if ('pictures' in body) {
        // UAS starts the program in this folder.
        if (principal.via !== 'bootstrap') return sendJson(res, 403, { error: 'Only the owner can change this.' });
        const change = (typeof body['pictures'] === 'object' ? body['pictures'] : {}) as Record<string, unknown>;
        const { share, there } = change;
        if (this.share === undefined && (share !== undefined || there !== undefined))
          return sendJson(res, 400, { error: 'A company server cannot share pictures.' });
        if (typeof there === 'string')
          try {
            readCode(there);
          } catch (err) {
            return sendJson(res, 400, (err as PlainError).body());
          }
        const far = there === undefined ? this.pictures().there : typeof there === 'string';
        const pictures = UasConfigSchema.shape.pictures.safeParse({ ...this.runtime.config.pictures, ...change });
        if (!pictures.success) return sendJson(res, 400, { error: zodMessage(pictures.error) });
        const folder = pictures.data.folder ?? findComfy();
        if (pictures.data.on && !far && (folder === undefined || !isComfy(folder)))
          return sendJson(res, 400, new PlainError('pic.noComfy').body());
        patch['pictures'] = { on: pictures.data.on, ...(folder !== undefined ? { folder } : {}) };
        const envPath = join(this.configDir, '.env');
        if (there !== undefined)
          writeEnvValue(envPath, SHARE_CODE, typeof there === 'string' ? there.trim() : undefined);
        // Off forgets the pass: a code that somebody has does not work any more.
        if (typeof share === 'boolean' && share !== (process.env[SHARE_PASS] !== undefined))
          writeEnvValue(envPath, SHARE_PASS, share ? newPass() : undefined);
        await this.share?.check();
      }
      if ('phone' in body) {
        const on = body['phone'];
        if (typeof on !== 'boolean') return sendJson(res, 400, { error: '`phone` must be true or false' });
        if (phone || this.phone === undefined || principal.via !== 'bootstrap')
          return sendJson(res, 403, { error: 'Do this on the computer.' });
        // Off forgets the pass, and on makes a new one: an old link does not work any more.
        if (on !== (process.env[PHONE_PASS] !== undefined)) {
          const envPath = join(this.configDir, '.env');
          writeEnvValue(envPath, PHONE_PASS, on ? newPass() : undefined);
          // The site door dies with the Tailscale door: a new code and key for every turn on.
          writeEnvValue(envPath, PHONE_RELAY_CODE, on ? newRelayCode() : undefined);
          writeEnvValue(envPath, PHONE_RELAY_KEY, on ? newRelayKey() : undefined);
          this.phone.shut();
        }
        this.phone.check();
        if (Object.keys(patch).length === 0) return sendJson(res, 200, { ok: true });
      }
      if (Object.keys(patch).length === 0)
        return sendJson(res, 400, {
          error:
            'Send `defaultModel`, `defaultMode`, `notch`, `fox`, `phone`, `pictures`, `spendingLimit`, `absolute`, `checks`, `compare`, `autoAdd`, `autoUse`, `autoOn` and/or `escalateModel`',
        });
      updateGlobalConfig(this.configDir, patch);
      this.reloadSettings();
      return sendJson(res, 200, { ok: true });
    }
    if (path === '/api/v1/settings/providers' && method === 'POST') {
      const body = await readJsonBody(req);
      const id = body['id'];
      if (typeof id !== 'string' || !PROVIDER_ID.test(id)) return sendJson(res, 400, { error: 'Invalid provider id' });
      if (typeof body['baseUrl'] !== 'string') return sendJson(res, 400, { error: '`baseUrl` is required' });
      const idProblem = customProviderIdProblem(id, this.runtime.config);
      if (idProblem !== undefined) return sendJson(res, idProblem.status, { error: idProblem.error });
      const name = body['name'];
      if (name !== undefined && (typeof name !== 'string' || name.trim() === '')) {
        return sendJson(res, 400, { error: '`name` must be non-empty' });
      }
      const apiKeyEnv = body['apiKeyEnv'];
      if (apiKeyEnv !== undefined && (typeof apiKeyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv))) {
        return sendJson(res, 400, { error: 'Invalid `apiKeyEnv`' });
      }
      updateSavedProvider(this.configDir, id, {
        enabled: true,
        baseUrl: secureUrl.parse(body['baseUrl']),
        ...(typeof name === 'string' ? { name: name.trim() } : {}),
        ...(typeof apiKeyEnv === 'string' ? { apiKeyEnv } : {}),
      });
      this.reloadSettings();
      return sendJson(res, 200, { ok: true, id });
    }
    const signInPath = path.match(/^\/api\/v1\/settings\/providers\/([^/]+)\/sign-in$/);
    if (signInPath && (method === 'POST' || method === 'GET' || method === 'DELETE')) {
      const id = decodeURIComponent(signInPath[1]!);
      try {
        if (method === 'POST') return sendJson(res, 200, await this.subscriptions.start(this.runtime.config, id));
        if (method === 'GET') return sendJson(res, 200, await this.subscriptions.status(id));
        return sendJson(res, 200, await this.subscriptions.logout(this.runtime.config, id));
      } catch (err) {
        if (err instanceof SubscriptionSessionError) return sendJson(res, err.status, { error: err.message });
        throw err;
      }
    }
    const cloudPath = path.match(/^\/api\/v1\/settings\/providers\/([^/]+)\/(cloud|check)$/);
    if (cloudPath) {
      const id = decodeURIComponent(cloudPath[1]!);
      if (!isCloud(id)) return sendJson(res, 400, { error: 'Unknown cloud provider' });
      if (method === 'PUT' && cloudPath[2] === 'cloud') {
        const body = await readJsonBody(req);
        try {
          saveCloud(this.configDir, id, body.fields, this.runtime.audit);
        } catch {
          return sendJson(res, 400, { error: 'Could not save cloud settings' });
        }
        this.reloadSettings();
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'POST' && cloudPath[2] === 'check') {
        let fields;
        try {
          fields = configuredCloud(id, this.runtime.config.providers[id]);
        } catch {
          return sendJson(res, 400, { error: 'Invalid cloud settings' });
        }
        const key = JSON.stringify([id, fields]);
        let checking = this.cloudChecks.get(key);
        if (!checking) {
          checking = checkCloud(id, fields, this.cloudRun).finally(() => this.cloudChecks.delete(key));
          this.cloudChecks.set(key, checking);
        }
        const result = await checking;
        this.runtime.audit.record({ action: 'provider.cloud.check', target: id, outcome: result.ok ? 'ok' : 'failed' });
        return sendJson(res, 200, result);
      }
    }

    const settingsProvider = path.match(/^\/api\/v1\/settings\/providers\/([^/]+)$/);
    if (settingsProvider && method === 'POST') {
      const body = await readJsonBody(req);
      if (typeof body['enabled'] !== 'boolean') return sendJson(res, 400, { error: '`enabled` must be boolean' });
      const id = decodeURIComponent(settingsProvider[1]!);
      if (body.enabled && (isCloud(id) || Object.hasOwn(PLANNED_CLOUDS, id))) {
        const rows = await providerRows(this.runtime.config, {
          copilot: this.runtime.copilot,
          signedIn: (key) => this.subscriptions.signedIn(key),
        });
        const error = cloudEnableError(rows.find((row) => row.id === id)!);
        if (error) return sendJson(res, 400, { error });
      }
      setProviderOn(this.configDir, id, body['enabled']);
      this.reloadSettings();
      return sendJson(res, 200, { ok: true, id, enabled: body['enabled'] });
    }
    const providerKeyPath = path.match(/^\/api\/v1\/settings\/providers\/([^/]+)\/key$/);
    if (providerKeyPath && (method === 'PUT' || method === 'DELETE')) {
      const id = decodeURIComponent(providerKeyPath[1]!);
      const config = this.runtime.config;
      const name = keyEnvName(config, id);
      const baseUrl = providerEndpoint(config, id);
      if (name === undefined || (baseUrl === undefined && !isCloud(id)))
        return sendJson(res, 400, { error: 'This provider does not use an API key' });
      const envPath = join(this.configDir, '.env');
      // A key from the shell wins over the saved one: the page must say so.
      const shell = isShellValue(name) ? { shell: name } : {};
      if (method === 'DELETE') {
        writeEnvValue(envPath, name, undefined);
        updateSavedProvider(this.configDir, id, { apiKey: undefined, apiKeyEnv: undefined });
        this.runtime.audit.record({ action: 'provider.key.remove', target: id, outcome: 'ok' });
        this.reloadSettings();
        return sendJson(res, 200, { ok: true, ...shell });
      }
      const body = await readJsonBody(req);
      const key = body['key'];
      if (typeof key !== 'string' || key === '' || /[\r\n]/.test(key))
        return sendJson(res, 400, { error: '`key` is required' });
      writeEnvValue(envPath, name, key);
      await this.subscriptions.dropKeyCopy(config, id); // one copy only (D2)
      updateSavedProvider(this.configDir, id, { apiKey: undefined, apiKeyEnv: name });
      this.runtime.audit.record({ action: 'provider.key.set', target: id, outcome: 'ok' });
      this.reloadSettings();
      if (isCloud(id)) return sendJson(res, 200, { saved: true, ...shell });
      const result = await checkKey(id, key, baseUrl!);
      return sendJson(res, 200, { ...result, ...shell });
    }

    // ── CC-005: routing (default model + routes) ──────────────────────────
    if (path === '/api/v1/routing' && method === 'GET') {
      const saved = UasConfigSchema.safeParse(
        (() => {
          try {
            return JSON.parse(readFileSync(join(this.configDir, 'config.json'), 'utf8')) as unknown;
          } catch {
            return {};
          }
        })()
      );
      const pick = (c: { defaultModel?: string | undefined; routes: unknown }) => ({
        ...(c.defaultModel !== undefined ? { defaultModel: c.defaultModel } : {}),
        routes: c.routes,
      });
      return sendJson(res, 200, {
        active: pick(this.runtime.config),
        saved: saved.success ? pick(saved.data) : pick(this.runtime.config),
      });
    }
    if (path === '/api/v1/routing' && method === 'POST') {
      const body = await readJsonBody(req);
      const patch: Record<string, unknown> = {};
      if ('defaultModel' in body) {
        const dm = body['defaultModel'];
        if (dm !== null && (typeof dm !== 'string' || dm.trim() === '')) {
          return sendJson(res, 400, { error: '`defaultModel` must be a model id or null' });
        }
        patch['defaultModel'] = dm === null ? undefined : (dm as string).trim();
      }
      if ('routes' in body) {
        const routes = UasConfigSchema.shape.routes.safeParse(body['routes']);
        if (!routes.success) return sendJson(res, 400, { error: zodMessage(routes.error) });
        patch['routes'] = routes.data;
      }
      if (Object.keys(patch).length === 0) return sendJson(res, 400, { error: 'Send `defaultModel` and/or `routes`' });
      try {
        updateGlobalConfig(this.configDir, patch);
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
      // It is saved. Only a runtime with a fixed provider (tests, `--mock`) cannot take it at once.
      let restartRequired = false;
      try {
        this.reloadSettings();
      } catch {
        restartRequired = true;
      }
      return sendJson(res, 200, { ok: true, restartRequired });
    }

    // ── CC-006: project, worktrees, sessions ──────────────────────────────
    if (path === '/api/v1/project' && method === 'GET') {
      return sendJson(res, 200, {
        cwd: this.runtime.cwd,
        name: basename(this.runtime.cwd),
        git: await gitInfo(this.runtime.cwd),
        sessions: this.runtime.sessions.listSessions().length,
        tasks: this.runtime.tasks.listTasks().length,
      });
    }
    const sessionDelete = path.match(/^\/api\/v1\/sessions\/([^/]+)$/);
    if (sessionDelete && method === 'DELETE') {
      const id = decodeURIComponent(sessionDelete[1]!);
      const meta = this.runtime.sessions.getSession(id)?.metadata;
      // Only the owner (or an admin) deletes a shared session; members may read and continue it.
      const owner = meta?.['owner'];
      if (this.identity !== undefined && principal.user.role !== 'admin' && owner !== principal.user.id) {
        return sendJson(res, 404, { error: 'Session not found' });
      }
      return this.runtime.sessions.deleteSession(id)
        ? sendJson(res, 200, { ok: true })
        : sendJson(res, 404, { error: 'Session not found' });
    }

    // ── CC-007: workflows ─────────────────────────────────────────────────
    if (path === '/api/v1/workflows' && method === 'GET') {
      return sendJson(res, 200, { workflows: this.workflows.list() });
    }
    if (path === '/api/v1/workflows' && method === 'POST') {
      const parsed = WorkflowSpecSchema.safeParse(await readJsonBody(req));
      if (!parsed.success) return sendJson(res, 400, { error: zodMessage(parsed.error) });
      if (parsed.data.agent !== undefined && this.runtime.agents.get(parsed.data.agent) === undefined) {
        return sendJson(res, 400, { error: `Unknown agent "${parsed.data.agent}"` });
      }
      return sendJson(res, 202, { workflow: this.workflows.start(parsed.data) });
    }
    const workflowMatch = path.match(/^\/api\/v1\/workflows\/([^/]+)(?:\/(gate|stop))?$/);
    if (workflowMatch && method === 'GET' && workflowMatch[2] === undefined) {
      const workflow = this.workflows.get(decodeURIComponent(workflowMatch[1]!));
      return workflow !== undefined
        ? sendJson(res, 200, { workflow })
        : sendJson(res, 404, { error: 'Workflow not found' });
    }
    if (workflowMatch && method === 'POST' && workflowMatch[2] === 'gate') {
      const decision = (await readJsonBody(req))['decision'];
      if (decision !== 'approve' && decision !== 'reject') {
        return sendJson(res, 400, { error: '`decision` must be approve or reject' });
      }
      return this.workflows.decide(decodeURIComponent(workflowMatch[1]!), decision)
        ? sendJson(res, 200, { ok: true })
        : sendJson(res, 404, { error: 'No gate is waiting on this workflow' });
    }
    if (workflowMatch && method === 'POST' && workflowMatch[2] === 'stop') {
      return this.workflows.stop(decodeURIComponent(workflowMatch[1]!))
        ? sendJson(res, 200, { ok: true })
        : sendJson(res, 404, { error: 'No running workflow with that id' });
    }

    // ── CC-009: run traces (live monitoring) + permissions ────────────────
    const traceDir = join(this.runtime.cwd, '.uas', 'traces');
    if (path === '/api/v1/runs' && method === 'GET') {
      const ids = listTraces(traceDir)
        .map((id) => ({ id, mtime: statSync(join(traceDir, `${id}.jsonl`)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, MAX_RUNS);
      return sendJson(res, 200, { runs: ids.map(({ id }) => runSummary(traceDir, id)) });
    }
    if ((path === '/api/v1/observability' || path === '/api/v1/observability/events') && method === 'GET') {
      const q = (k: string) => url.searchParams.get(k) || undefined;
      const state = q('state');
      if (state !== undefined && !(RUN_STATES as readonly string[]).includes(state)) {
        return sendJson(res, 400, { error: `state: use ${RUN_STATES.join(', ')}` });
      }
      const filter: TraceFilter = {
        ...(q('model') !== undefined ? { model: q('model')! } : {}),
        ...(q('agent') !== undefined ? { agent: q('agent')! } : {}),
        ...(q('tool') !== undefined ? { tool: q('tool')! } : {}),
        ...(state !== undefined ? { state: state as RunState } : {}),
        ...(q('since') !== undefined ? { since: q('since')! } : {}),
      };
      if (path === '/api/v1/observability') return sendJson(res, 200, analyzeTraces(traceDir, filter));
      const kind = q('kind') ?? '';
      if (!(EVENT_QUERIES as readonly string[]).includes(kind)) {
        return sendJson(res, 400, { error: `kind: use ${EVENT_QUERIES.join(', ')}` });
      }
      return sendJson(res, 200, { events: findTraceEvents(traceDir, kind as EventQuery, filter) });
    }
    const runMatch = path.match(/^\/api\/v1\/runs\/([^/]+)$/);
    if (runMatch && method === 'GET') {
      const id = decodeURIComponent(runMatch[1]!);
      if (!RUN_ID.test(id) || !existsSync(join(traceDir, `${id}.jsonl`))) {
        return sendJson(res, 404, { error: 'Run not found' });
      }
      return sendJson(res, 200, { run: runSummary(traceDir, id), events: readTrace(join(traceDir, `${id}.jsonl`)) });
    }
    if (path === '/api/v1/permissions' && method === 'GET') {
      const p = this.runtime.policy.effective;
      return sendJson(res, 200, {
        layers: p.layers,
        resourceLimits: p.resourceLimits,
        protectedConfigs: p.protectedConfigs,
        gatedOps: p.gatedOps,
        delegation: p.delegation,
      });
    }

    if (path === '/api/v1/knowledge' && method === 'GET') {
      const query = url.searchParams.get('query') ?? '';
      const topK = intParam(url.searchParams.get('topK'));
      const alpha = floatParam(url.searchParams.get('alpha'));
      const results = this.runtime.knowledge.search(query, {
        ...(topK !== undefined ? { topK } : {}),
        ...(alpha !== undefined ? { alpha } : {}),
      });
      return sendJson(res, 200, { results });
    }

    if (path === '/api/v1/knowledge/ask' && method === 'POST') {
      const body = await readJsonBody(req);
      const query = typeof body['query'] === 'string' ? (body['query'] as string) : '';
      if (query === '') return sendJson(res, 400, { error: '`query` is required' });
      const model = typeof body['model'] === 'string' ? (body['model'] as string) : undefined;
      if (model === undefined) return sendJson(res, 400, { error: '`model` is required' });
      const topK = intParam(body['topK']);
      const result = await this.runtime.knowledge.ask(query, this.runtime.engine, model, {
        ...(topK !== undefined ? { topK } : {}),
      });
      return sendJson(res, 200, { answer: result.answer, citations: result.citations });
    }

    if (path === '/api/v1/prompts' && method === 'GET') {
      const prompts = this.runtime.prompts.list().map((t) => ({
        id: t.id,
        name: t.name,
        version: t.version,
        variables: t.variables,
        ...(t.description !== undefined ? { description: t.description } : {}),
        createdAt: t.createdAt,
      }));
      return sendJson(res, 200, { prompts });
    }

    const promptMatch = path.match(/^\/api\/v1\/prompts\/([^/]+)$/);
    if (promptMatch && method === 'GET') {
      const name = decodeURIComponent(promptMatch[1]!);
      const version = url.searchParams.get('version') ?? undefined;
      const template = this.runtime.prompts.get(name, version);
      if (template === undefined) return sendJson(res, 404, { error: `Prompt '${name}' not found` });
      return sendJson(res, 200, { prompt: template });
    }

    if (path === '/api/v1/prompts/scan' && method === 'POST') {
      const body = await readJsonBody(req);
      const text = typeof body['text'] === 'string' ? (body['text'] as string) : '';
      if (text === '') return sendJson(res, 400, { error: '`text` is required' });
      const report = this.runtime.prompts.scan(text);
      return sendJson(res, 200, { blocked: report.blocked, findings: report.findings });
    }

    // An unknown API path is a JSON 404, never the dashboard page.
    return sendJson(res, 404, { error: `Not found: ${method} ${path}` });
  }

  /**
   * Serve a static file from `staticDir` for `path`, with an SPA fallback to
   * `index.html`. Returns true when a response was sent.
   */
  private serveStatic(res: ServerResponse, path: string): boolean {
    if (this.staticDir === undefined) return false;
    const root = resolve(this.staticDir);
    if (!existsSync(root) || !statSync(root).isDirectory()) return false;

    // A direct file (e.g. /assets/index-abc.js) is served as-is.
    const direct = resolveStaticFile(root, path);
    if (direct !== null && existsSync(direct) && statSync(direct).isFile()) {
      return this.sendFile(res, direct);
    }

    // SPA fallback: any other path serves index.html (client-side routing).
    const index = join(root, 'index.html');
    if (existsSync(index)) return this.sendFile(res, index);
    return false;
  }

  private sendFile(res: ServerResponse, file: string): boolean {
    const type = MIME_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': type });
    // A file removed between stat and read must not crash the server.
    createReadStream(file)
      .on('error', () => res.destroy())
      .pipe(res);
    return true;
  }

  /** Admin routes other subsystems registered (kill switch, org policy, ...). */
  private async extraAdmin(method: string, path: string, url: URL, ctx: AdminContext) {
    for (const handler of this.adminHandlers) {
      const reply = await handler(method, path, url, ctx);
      if (reply !== undefined) return reply;
    }
    return undefined;
  }

  private startTask(
    task: string,
    model: string | undefined,
    sessionId: string | undefined,
    agent?: string,
    on: { readonly actor?: string; readonly tenant?: string; readonly role?: Role; readonly runtime?: UasRuntime } = {}
  ): ActiveTask {
    const id = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const abort = new AbortController();
    const runtime = on.runtime ?? this.runtime;
    const run = (): Promise<AgentResult> =>
      runtime.runTask({
        task,
        // The trace file is named after the task: GET /api/v1/runs/<taskId> (dashboard side panel).
        runId: id,
        signal: abort.signal,
        ...(on.actor !== undefined ? { actor: on.actor } : {}),
        ...(on.tenant !== undefined ? { tenant: on.tenant } : {}),
        ...(on.role !== undefined ? { role: on.role } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(agent !== undefined ? { agent } : {}),
        onEvent: (event) => {
          const record =
            event.type === 'iteration'
              ? { type: 'iteration', iteration: event.iteration, toolCalls: [...event.toolCalls] }
              : { type: 'result', result: event.result };
          if (event.type === 'iteration') {
            active.iteration = event.iteration;
            active.sessionId ??= event.sessionId;
          } else {
            active.ok = event.result.ok;
            active.stopReason = event.result.stopReason;
            active.sessionId ??= event.result.sessionId;
          }
          this.summaries.status(active, runtime, event.type === 'result' ? 'idle' : 'working');
          active.events.push(record);
          for (const listener of active.listeners) listener(record);
          if (event.type === 'result') active.done = true;
        },
      });
    // Caller-controlled model names and prompts may contain private material.
    const modelLabel = model === undefined ? 'Default' : 'Selected';
    const active: ActiveTask = {
      modelLabel,
      id,
      task,
      ...(agent !== undefined ? { agent } : {}),
      ...(on.actor !== undefined ? { actor: on.actor } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      startedAt: Date.now(),
      iteration: 0,
      events: [],
      listeners: new Set(),
      done: false,
      abort,
      // Approvals asked during this run name this task.
      result: this.approvals !== undefined ? this.approvals.runFor(id, run) : run(),
    };
    this.tasks.set(id, active);
    this.summaries.status(active, runtime, 'working');
    // A finished task stays replayable for a while, then is dropped. A task that
    // throws ends its stream with an error result instead of an unhandled rejection.
    const forget = (): void => void setTimeout(() => this.tasks.delete(id), FINISHED_TASK_TTL_MS).unref();
    active.result.then(forget, (err: unknown) => {
      const record = { type: 'result', result: { ok: false, stopReason: 'error', error: String(err) } };
      active.events.push(record);
      active.ok = false;
      active.done = true;
      this.summaries.status(active, runtime, 'idle');
      for (const listener of active.listeners) listener(record);
      forget();
    });
    return active;
  }

  private streamTask(res: ServerResponse, id: string): void {
    const active = this.tasks.get(id);
    if (active === undefined) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Task not found' }));
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    // Replay events already emitted, then follow live ones.
    const send = (event: { type: string; [key: string]: unknown }) => {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    for (const event of active.events) send(event);
    if (active.done) {
      res.write(`event: done\ndata: {}\n\n`);
      res.end();
      return;
    }
    const listener = (event: { type: string; [key: string]: unknown }) => {
      send(event);
      if (event.type === 'result') {
        res.write(`event: done\ndata: {}\n\n`);
        res.end();
      }
    };
    active.listeners.add(listener);
    res.on('close', () => active.listeners.delete(listener));
  }
}

/** Create and start an API server. */
export async function startApiServer(options: ApiServerOptions): Promise<{ server: UasApiServer; port: number }> {
  const server = new UasApiServer(options);
  const port = await server.listen();
  return { server, port };
}
