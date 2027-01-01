/**
 * UAS dashboard — API client (CC-002).
 *
 * A thin `fetch` client for the UAS native API (IP-004). The base URL is
 * relative by default so the dashboard works when served from the same origin
 * as the API (`uas serve`) and in dev (Vite proxy). An explicit base can be
 * supplied via `VITE_UAS_API_BASE`.
 */
import { isMessageKey, translate, type Vars } from '../i18n';
import type {
  AgentDefinition,
  AgentInput,
  ApiRouteInfo,
  ApprovalDecision,
  CostInfo,
  DoctorCheck,
  HardwareInfo,
  HealthInfo,
  InstallResult,
  MarketCapability,
  MarketSource,
  MemoryEntry,
  MemoryHit,
  MemoryInput,
  MemoryRead,
  ModelInfo,
  ModelPrice,
  NotchSettings,
  OllamaPullStatus,
  PendingApproval,
  PermissionsInfo,
  ResourceSnapshot,
  AuditEntry,
  CostReport,
  KillState,
  OrgPolicyBundle,
  OrgTeam,
  OrgUser,
  Role,
  ProjectInfo,
  ProviderDetail,
  ProviderSaveInput,
  ProviderSaveResult,
  ProviderTestInput,
  RoutingInfo,
  BenchRun,
  HarnessProposal,
  TraceFilter,
  TraceTotals,
  Route,
  SettingsInfo,
  SubscriptionStatus,
  RunSummary,
  SessionDetail,
  SessionSummary,
  TaskInfo,
  StatusInfo,
  TraceEvent,
  UasId,
  WorkItem,
  ChatWorkflow,
  Workflow,
  WorkflowSpec,
} from './types';

export interface PicturesChange {
  on?: boolean;
  folder?: string;
  share?: boolean;
  /** The code of another computer; null: this one makes them again. */
  there?: string | null;
}
/** What a button under a picture or sound asks for. */
export interface PictureRequest {
  text: string;
  prompt: string;
  shape?: string;
  big?: boolean;
  seed?: number;
  from?: string;
  confirm?: boolean;
  own?: boolean;
  local?: boolean;
  sound?: Sound | undefined;
}

const BASE: string =
  (globalThis as { __UAS_API_BASE__?: string }).__UAS_API_BASE__ ??
  (import.meta.env.VITE_UAS_API_BASE as string | undefined) ??
  '';

/**
 * An SSO callback can include `#token=<key>`. Keep the key for this tab
 * (sessionStorage), take it out of the address bar, and send it as a Bearer
 * header on every call.
 *
 * The phone opens `#phone=<pass>`. That stays in the address: "Add to Home Screen" saves the address, and the
 * new icon has a memory of its own.
 */
const inLink = new URLSearchParams(window.location.hash.slice(1));
/** This page is on the phone of the owner. */
export const onPhone = inLink.has('phone');
function readApiKey(): string | null {
  if (onPhone) return inLink.get('phone');
  const fromLink = inLink.get('token');
  if (fromLink !== null && fromLink !== '') {
    sessionStorage.setItem('uas.apiKey', fromLink);
    history.replaceState(null, '', window.location.pathname + window.location.search);
  }
  return sessionStorage.getItem('uas.apiKey');
}
const API_KEY = readApiKey();
// A new `uas serve` link pasted into an open tab changes only the `#`, so the
// browser does not load the page again: load it, so the new key is read.
window.addEventListener('hashchange', () => {
  const now = new URLSearchParams(window.location.hash.slice(1));
  if (now.has('token') || now.has('phone')) window.location.reload();
});

/** Sent on `window` when the server does not accept the key (or there is none). */
export const UNAUTHORIZED = 'uas:unauthorized';
/** Sent on `window` when a request gets no answer: the service is away. */
export const NO_ANSWER = 'uas:no-answer';

/** True when this tab holds a login from SSO, which can be ended here. An API key cannot. */
export const signedInWithSso = API_KEY?.startsWith('uasl_') === true;

export type SignInMethod = 'saml' | 'oidc';
export const signInUrl = (method: SignInMethod): string =>
  `${BASE}${method === 'saml' ? '/auth/saml/login' : '/auth/login'}`;

/** Why the last SSO sign-in failed: the server sends the browser back with `#sign-in=<reason>`. */
export function takeSignInError(): string | null {
  const reason = new URLSearchParams(window.location.hash.slice(1)).get('sign-in');
  if (reason !== null) history.replaceState(null, '', window.location.pathname + window.location.search);
  return reason;
}

function headers(): Record<string, string> {
  return { 'content-type': 'application/json', ...(API_KEY !== null ? { authorization: `Bearer ${API_KEY}` } : {}) };
}

/** Throw on a failed call, with the server's `error` text when it sent one (e.g. a 400 says what is wrong). */
/** The server said no. `short` is its own plain sentence; `details` is the technical part. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly short: string,
    readonly details?: string,
    readonly status = 0,
    /** Which problem it is, when the page can do something about it. */
    readonly code?: string,
    /** `short` is a text for the user, in the language of this page. */
    readonly plain = false
  ) {
    super(message);
  }
}

async function check(res: Response, path: string): Promise<void> {
  if (res.status === 401) {
    window.dispatchEvent(new Event(UNAUTHORIZED));
    throw new Error('UAS needs access. Enter your key.');
  }
  if (res.ok) return;
  let short = '';
  let details: string | undefined;
  let code: string | undefined;
  let plain = false;
  try {
    const body = (await res.json()) as { [name in 'error' | 'details' | 'code' | 'key']?: unknown } & { values?: Vars };
    if (typeof body.code === 'string') code = body.code;
    if (typeof body.error === 'string') short = body.error;
    // The service names the text: say it in the language of this page.
    if (isMessageKey(body.key)) {
      short = translate(document.documentElement.lang, body.key, body.values);
      plain = true;
    }
    if (typeof body.details === 'string') details = body.details;
  } catch {
    // No JSON body: the status is all we have.
  }
  throw new ApiError(
    `UAS API ${res.status} on ${path}${short !== '' ? `: ${short}` : ''}`,
    short,
    details,
    res.status,
    code,
    plain
  );
}

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: headers(),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }).catch((e: unknown) => {
    // No answer at all: the service is away. The browser says only "Failed to fetch".
    if (path !== '/health') window.dispatchEvent(new Event(NO_ANSWER));
    throw Object.assign(new Error(e instanceof Error ? e.message : String(e)), { code: 'SERVICE_STOPPED' });
  });
  await check(res, path);
  return (await res.json()) as T;
}

function get<T>(path: string): Promise<T> {
  return send('GET', path);
}

function post<T>(path: string, body: unknown): Promise<T> {
  return send('POST', path, body);
}

const enc = encodeURIComponent;

/**
 * Read a stream of events. When it breaks, it connects again by itself, and waits longer each time.
 * `onOpen` runs at each connection: what happened in between is not sent again.
 */
async function follow<T>(
  path: string,
  onEvent: (event: T) => void,
  signal: AbortSignal,
  onOpen?: () => void
): Promise<void> {
  for (let wait = 500; !signal.aborted; wait = Math.min(wait * 2, 5000)) {
    try {
      const res = await fetch(`${BASE}${path}`, { headers: headers(), signal });
      if (res.status === 404) return;
      await check(res, path);
      onOpen?.();
      const reader = res.body!.getReader();
      const chunks = async function* (): AsyncGenerator<Uint8Array> {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          yield value;
        }
      };
      for await (const event of readEvents<T>(chunks())) {
        wait = 500;
        onEvent(event);
      }
    } catch {
      // The page already shows that the service is away.
    }
    if (!signal.aborted) await new Promise((done) => setTimeout(done, wait));
  }
}

/** One line of the feed about all chats (`GET /api/v1/events`). */
export interface ServiceEvent {
  readonly store?: AutoChange;
  readonly type: string;
  readonly chatId?: string;
  readonly title?: string;
  readonly model?: string;
  readonly mode?: string;
  readonly status?: ChatSummary['state'];
  /** `limit.warning`. */
  readonly limit?: LimitRow;
  readonly costUsd?: number;
}

import {
  readEvents,
  type AgentPlan,
  type Schedule,
  type ScheduleInput,
  type ScheduleRow,
  type UpdateState,
  type FileChange,
  type LimitRow,
  type ChatEvent,
  type ChatSummary,
  type ChatView,
  type SlashCommand,
  Sound,
} from '../../../src/control/chat/contract';
import type {
  AddPlan,
  AutoChange,
  CatalogList,
  InstalledItem,
  PluginChoice,
  ServerHit,
} from '../../../src/ecosystem/store/contract';
export const api = {
  update: () => get<UpdateState>('/api/v1/update'),
  updateCheck: () => post<UpdateState>('/api/v1/update/check', {}),
  updateStart: () => post<UpdateState>('/api/v1/update', {}),
  schedules: () => get<{ schedules: readonly ScheduleRow[] }>('/api/v1/schedules'),
  scheduleAdd: (body: ScheduleInput) => post<{ schedule: Schedule }>('/api/v1/schedules', body),
  schedulePatch: (id: string, body: Partial<ScheduleInput> & { on?: boolean }) =>
    send<{ schedule: Schedule }>('PATCH', `/api/v1/schedules/${enc(id)}`, body),
  scheduleRemove: (id: string) => send<{ removed: true }>('DELETE', `/api/v1/schedules/${enc(id)}`),
  scheduleRun: (id: string) => post<{ schedule: Schedule }>(`/api/v1/schedules/${enc(id)}/run`, {}),
  chats: (q = '') => get<{ chats: readonly ChatSummary[] }>(`/api/v1/chats?limit=200&q=${enc(q)}`),
  chatGet: (id: string) => get<{ chat: ChatSummary }>(`/api/v1/chats/${enc(id)}`),
  chatCreate: (body: { cwd?: string; model?: string; mode?: string }) =>
    post<{ chat: ChatSummary }>('/api/v1/chats', body),
  chatPatch: (
    id: string,
    body: { title?: string; model?: string; effort?: string; mode?: string; pinned?: boolean; worktree?: boolean }
  ) => send<{ chat: ChatSummary }>('PATCH', `/api/v1/chats/${enc(id)}`, body),
  chatDelete: (id: string) => send<{ removed: true }>('DELETE', `/api/v1/chats/${enc(id)}`),
  chatSend: (id: string, body: { text: string; files: readonly string[]; confirm?: boolean }) =>
    post<{ turnId: string }>(`/api/v1/chats/${enc(id)}/messages`, body),
  chatUpload: (id: string, name: string, data: string) =>
    post<{ path: string }>(`/api/v1/chats/${enc(id)}/files`, { name, data }),
  chatAnswer: (id: string, approval: string, decision: 'approve' | 'always' | 'deny') =>
    post<{ ok: true }>(`/api/v1/chats/${enc(id)}/approvals`, { id: approval, decision }),
  chatStop: (id: string) => post<{ stopping: boolean }>(`/api/v1/chats/${enc(id)}/stop`, {}),
  chatBranch: (id: string, turnId: string) =>
    post<{ chat: ChatSummary }>(`/api/v1/chats/${enc(id)}/branch`, { turnId }),
  chatMakePicture: (id: string, body: PictureRequest) =>
    post<{ turnId: string }>(`/api/v1/chats/${enc(id)}/pictures`, body),
  chatSavePicture: (id: string, picture: string) =>
    post<{ path: string }>(`/api/v1/chats/${enc(id)}/pictures/${enc(picture)}`, {}),
  async chatPicture(id: string, picture: string): Promise<Blob> {
    const path = `/api/v1/chats/${enc(id)}/pictures/${enc(picture)}`;
    const res = await fetch(`${BASE}${path}`, { headers: headers() });
    await check(res, path);
    return res.blob();
  },
  chatCompact: (id: string) => post<{ ok: true }>(`/api/v1/chats/${enc(id)}/compact`, {}),
  chatAgents: (id: string, plan: AgentPlan) => post<{ ok: true }>(`/api/v1/chats/${enc(id)}/agents`, plan),
  chatChanges: (id: string) => get<{ changes: readonly FileChange[] }>(`/api/v1/chats/${enc(id)}/changes`),
  chatMerge: (id: string) => post<{ files: readonly string[] }>(`/api/v1/chats/${enc(id)}/merge`, {}),
  chatUndo: (id: string, turnId: string, confirm = false) =>
    post<{ files: readonly string[] }>(`/api/v1/chats/${enc(id)}/undo`, { turnId, confirm }),
  chatCommands: (cwd: string) => get<{ commands: readonly SlashCommand[] }>(`/api/v1/chats/commands?cwd=${enc(cwd)}`),
  chatWorkflows: () => get<{ workflows: readonly ChatWorkflow[] }>('/api/v1/chats/workflows'),
  chatWorkflowAdd: (spec: Pick<WorkflowSpec, 'name' | 'stages' | 'agent'>) =>
    post<{ workflow: ChatWorkflow }>('/api/v1/chats/workflows', spec),
  chatWorkflowRemove: (command: string) => send<{ removed: true }>('DELETE', `/api/v1/chats/workflows/${enc(command)}`),
  chatFiles: (cwd: string, q: string) =>
    get<{ files: readonly string[] }>(`/api/v1/chats/files?cwd=${enc(cwd)}&q=${enc(q)}`),
  chat: (id: string) => get<{ chat: ChatView }>(`/api/v1/chats/${enc(id)}`),
  /** Follow one chat until `signal` ends it. Each connection starts with the whole chat. */
  chatFollow: (id: string, onEvent: (event: ChatEvent) => void, signal: AbortSignal) =>
    follow(`/api/v1/chats/${enc(id)}/stream`, onEvent, signal),
  /** Follow what happens in all chats: short summaries, for the notch. */
  eventsFollow: (onEvent: (event: ServiceEvent) => void, signal: AbortSignal, onOpen?: () => void) =>
    follow('/api/v1/events', onEvent, signal, onOpen),
  storeCatalog: () => get<CatalogList>('/api/v1/store/catalog'),
  storeServers: (query: string) =>
    get<{ servers: readonly ServerHit[] }>(`/api/v1/store/servers/${encodeURIComponent(query)}`),
  storeLogo: async (input: string): Promise<Blob> => {
    const path = `/api/v1/store/logo/${encodeURIComponent(input)}`;
    const res = await fetch(`${BASE}${path}`, { headers: headers() });
    await check(res, path);
    return res.blob();
  },
  storeInstalled: () => get<{ items: readonly InstalledItem[] }>('/api/v1/store/installed'),
  storePlan: (input: string) => post<{ plan: AddPlan | PluginChoice }>('/api/v1/store/add', { input, dryRun: true }),
  storeAdd: (body: { token: string; only: string[]; on: string[]; values: Record<string, string> }) =>
    post<{ item: InstalledItem }>('/api/v1/store/add', body),
  storePickFolder: () => post<{ path: string | null }>('/api/v1/store/pick-folder', {}),
  storeSwitch: (id: string, on: boolean, part?: string) =>
    send<{ item: InstalledItem }>('PATCH', `/api/v1/store/installed/${enc(id)}`, { on, part }),
  storeUpdate: (id: string) => post<{ plan?: AddPlan }>(`/api/v1/store/installed/${enc(id)}/update`, {}),
  storeRemove: (id: string) => send<{ removed: true }>('DELETE', `/api/v1/store/installed/${enc(id)}`),
  /** The company sign-in methods this server offers; empty in local mode. */
  signInMethods(): Promise<{ methods: readonly SignInMethod[] }> {
    return get('/auth/methods');
  },
  /** End this tab's SSO login on the server, and forget it here. */
  async signOut(): Promise<void> {
    try {
      await post('/api/v1/logout', {});
    } finally {
      sessionStorage.removeItem('uas.apiKey');
    }
  },
  health(): Promise<HealthInfo> {
    return get('/health');
  },
  status(): Promise<StatusInfo> {
    return get('/api/v1/status');
  },
  providers(): Promise<{ providers: readonly UasId[]; remote: readonly UasId[]; details: readonly ProviderDetail[] }> {
    return get('/api/v1/providers');
  },
  testProvider(body: ProviderTestInput): Promise<{ models: readonly string[] }> {
    return post('/api/v1/providers/test', body);
  },
  saveProvider(body: ProviderSaveInput): Promise<ProviderSaveResult> {
    return post('/api/v1/providers', body);
  },
  removeModel(providerId: string, model: string): Promise<{ models: readonly string[] }> {
    return send('DELETE', '/api/v1/providers', { providerId, model });
  },
  settings(): Promise<SettingsInfo> {
    return get('/api/v1/settings');
  },
  saveSettings(body: {
    defaultModel?: string | null;
    defaultMode?: string;
    notch?: Partial<NotchSettings>;
    spendingLimit?: number | null;
    absolute?: boolean;
    autoAdd?: boolean;
    autoUse?: boolean;
    autoOn?: boolean;
    checks?: boolean;
    compare?: boolean;
    escalateModel?: string | null;
    fox?: boolean;
    pictures?: PicturesChange;
    phone?: boolean;
  }): Promise<{ ok: boolean }> {
    return post('/api/v1/settings', body);
  },
  setProviderEnabled(id: UasId, enabled: boolean): Promise<{ ok: boolean }> {
    return post(`/api/v1/settings/providers/${enc(id)}`, { enabled });
  },
  setCloud(id: UasId, fields: Record<string, string | string[]>): Promise<{ ok: boolean }> {
    return send('PUT', `/api/v1/settings/providers/${enc(id)}/cloud`, { fields });
  },
  checkCloud(id: UasId): Promise<{ ok: boolean; message: string }> {
    return post(`/api/v1/settings/providers/${enc(id)}/check`, {});
  },
  setProviderKey(
    id: UasId,
    key: string
  ): Promise<{ works?: boolean; saved?: boolean; error?: string; offline?: true; shell?: string }> {
    return send('PUT', `/api/v1/settings/providers/${enc(id)}/key`, { key });
  },
  deleteProviderKey(id: UasId): Promise<{ ok: boolean; shell?: string }> {
    return send('DELETE', `/api/v1/settings/providers/${enc(id)}/key`);
  },
  startPlanSignIn(id: UasId): Promise<SubscriptionStatus> {
    return post(`/api/v1/settings/providers/${enc(id)}/sign-in`, {});
  },
  planSignInStatus(id: UasId): Promise<SubscriptionStatus> {
    return get(`/api/v1/settings/providers/${enc(id)}/sign-in`);
  },
  signOutPlan(id: UasId): Promise<SubscriptionStatus> {
    return send('DELETE', `/api/v1/settings/providers/${enc(id)}/sign-in`);
  },
  startOllamaPull(model: string): Promise<OllamaPullStatus> {
    return post('/api/v1/models/ollama/pull', { model });
  },
  ollamaPullStatus(model: string): Promise<OllamaPullStatus> {
    return get(`/api/v1/models/ollama/pull?model=${enc(model)}`);
  },
  /** `mcp`: also start each MCP server once. It can take some seconds. */
  doctor(mcp = false): Promise<{ checks: readonly DoctorCheck[] }> {
    return get(`/api/v1/doctor${mcp ? '?mcp=1' : ''}`);
  },
  doctorFix(fix: string): Promise<{ ok: true }> {
    return post('/api/v1/doctor/fix', { fix });
  },
  /** An error with no plain message yet: send its kind, never its text. */
  countError(kind: { errorClass: string; code?: string; step: string }): Promise<unknown> {
    return post('/api/v1/errors', kind);
  },
  cost(): Promise<CostInfo> {
    return get('/api/v1/cost');
  },
  approvals(): Promise<{ approvals: readonly PendingApproval[] }> {
    return get('/api/v1/approvals');
  },
  decide(id: string, decision: ApprovalDecision): Promise<{ ok: boolean }> {
    return post(`/api/v1/approvals/${encodeURIComponent(id)}`, { decision });
  },
  hardware(): Promise<HardwareInfo> {
    return get('/api/v1/hardware');
  },
  resources(): Promise<ResourceSnapshot> {
    return get('/api/v1/resources');
  },
  models(): Promise<{
    models: readonly ModelInfo[];
    prices?: Readonly<Record<string, ModelPrice>>;
    /** Provider id to the reason it gave no models. */
    problems?: Readonly<Record<string, string>>;
  }> {
    return get('/api/v1/models');
  },
  workItems(): Promise<{ workItems: readonly WorkItem[] }> {
    return get('/api/v1/work-items');
  },
  tasks(): Promise<{ tasks: readonly TaskInfo[] }> {
    return get('/api/v1/tasks');
  },
  /** Stop a task; one that waits for approval is stopped through its approval. Its trace: `run(taskId)`. */
  stopTask(id: string): Promise<{ id: string; stopping: boolean }> {
    return post(`/api/v1/tasks/${enc(id)}/stop`, {});
  },
  sessions(): Promise<{ sessions: readonly SessionSummary[] }> {
    return get('/api/v1/sessions');
  },
  session(id: UasId): Promise<{ session: SessionDetail }> {
    return get(`/api/v1/sessions/${encodeURIComponent(id)}`);
  },
  memory(query: string): Promise<{ results: readonly MemoryHit[] }> {
    return get(`/api/v1/memory?query=${encodeURIComponent(query)}`);
  },
  runTask(body: {
    task: string;
    model?: UasId;
    sessionId?: UasId;
    agent?: string;
  }): Promise<{ taskId: UasId; stream: string }> {
    return post('/api/v1/tasks', body);
  },

  // ── Advanced views (CC-004 … CC-009) ──
  agents(): Promise<{ agents: readonly AgentDefinition[] }> {
    return get('/api/v1/agents');
  },
  saveAgent(agent: AgentInput): Promise<{ agent: AgentDefinition }> {
    return post('/api/v1/agents', agent);
  },
  deleteAgent(id: string): Promise<{ ok: boolean }> {
    return send('DELETE', `/api/v1/agents/${enc(id)}`);
  },
  routing(): Promise<RoutingInfo> {
    return get('/api/v1/routing');
  },
  observability(filter: TraceFilter = {}): Promise<{ totals?: TraceTotals }> {
    const q = new URLSearchParams(Object.entries(filter)).toString();
    return get(`/api/v1/observability${q === '' ? '' : `?${q}`}`);
  },
  benchmarks(): Promise<{ runs?: readonly BenchRun[] }> {
    return get('/api/v1/eval/benchmarks');
  },
  harnessProposals(): Promise<{ proposals?: readonly HarnessProposal[] }> {
    return get('/api/v1/eval/harness/proposals');
  },
  /** With no model, from the eval data (free); with one, that model is asked (a paid call). */
  harnessPropose(model?: string): Promise<{ proposals: readonly HarnessProposal[]; note?: string }> {
    return post('/api/v1/eval/harness/proposals', model ? { model } : {});
  },
  harnessAct(id: string, action: 'test' | 'approve' | 'reject' | 'rollback'): Promise<{ proposal?: HarnessProposal }> {
    return post(`/api/v1/eval/harness/proposals/${enc(id)}/${action}`, {});
  },
  saveRouting(body: {
    defaultModel?: string | null;
    routes?: Route[];
  }): Promise<{ ok: boolean; restartRequired: boolean }> {
    return post('/api/v1/routing', body);
  },
  project(): Promise<ProjectInfo> {
    return get('/api/v1/project');
  },
  deleteSession(id: UasId): Promise<{ ok: boolean }> {
    return send('DELETE', `/api/v1/sessions/${enc(id)}`);
  },
  workflows(): Promise<{ workflows: readonly Workflow[] }> {
    return get('/api/v1/workflows');
  },
  startWorkflow(spec: WorkflowSpec): Promise<{ workflow: Workflow }> {
    return post('/api/v1/workflows', spec);
  },
  decideGate(id: string, decision: 'approve' | 'reject'): Promise<{ ok: boolean }> {
    return post(`/api/v1/workflows/${enc(id)}/gate`, { decision });
  },
  stopWorkflow(id: string): Promise<{ ok: boolean }> {
    return post(`/api/v1/workflows/${enc(id)}/stop`, {});
  },
  memoryEntries(): Promise<{ entries: readonly MemoryEntry[] }> {
    return get('/api/v1/memory');
  },
  memoryRead(id: string): Promise<MemoryRead> {
    return get(`/api/v1/memory/${enc(id)}`);
  },
  saveMemory(input: MemoryInput): Promise<{ id: string }> {
    return post('/api/v1/memory', input);
  },
  supersedeMemory(id: string, input: MemoryInput): Promise<{ id: string }> {
    return post(`/api/v1/memory/${enc(id)}/supersede`, input);
  },
  runs(): Promise<{ runs: readonly RunSummary[] }> {
    return get('/api/v1/runs');
  },
  run(id: string): Promise<{ run: RunSummary; events: readonly TraceEvent[] }> {
    return get(`/api/v1/runs/${enc(id)}`);
  },
  permissions(): Promise<PermissionsInfo> {
    return get('/api/v1/permissions');
  },

  // CC-012: org + team management (admin; an org admin sees their own org only).
  users(): Promise<{ users: OrgUser[] }> {
    return get('/api/v1/admin/users');
  },
  addUser(name: string, role: Role): Promise<{ user: OrgUser }> {
    return post('/api/v1/admin/users', { name, role });
  },
  updateUser(id: string, change: { role?: Role; disabled?: boolean }): Promise<{ user: OrgUser }> {
    return post(`/api/v1/admin/users/${enc(id)}`, change);
  },
  teams(): Promise<{ teams: OrgTeam[] }> {
    return get('/api/v1/admin/teams');
  },
  addTeam(name: string): Promise<{ team: OrgTeam }> {
    return post('/api/v1/admin/teams', { name });
  },
  setTeamMember(teamId: string, userId: string, member: boolean): Promise<{ team: OrgTeam }> {
    return post(`/api/v1/admin/teams/${enc(teamId)}/members`, { userId, member });
  },
  orgPolicy(): Promise<OrgPolicyBundle> {
    return get('/api/v1/org/policy');
  },
  installOrgPolicy(bundle: unknown): Promise<{ installed: boolean; version: number }> {
    return post('/api/v1/admin/org-policy', bundle);
  },
  audit(filter: {
    actor?: string;
    action?: string;
    limit?: number;
  }): Promise<{ total: number; entries: AuditEntry[] }> {
    const q = new URLSearchParams();
    if (filter.actor) q.set('actor', filter.actor);
    if (filter.action) q.set('action', filter.action);
    q.set('limit', String(filter.limit ?? 100));
    return get(`/api/v1/admin/audit?${q.toString()}`);
  },
  killSwitch(): Promise<KillState> {
    return get('/api/v1/admin/killswitch');
  },
  setKillSwitch(engaged: boolean, reason?: string): Promise<KillState> {
    return post('/api/v1/admin/killswitch', engaged ? { ...(reason ? { reason } : {}) } : { engaged: false });
  },
  costs(): Promise<CostReport> {
    return get('/api/v1/admin/costs');
  },

  // ── Marketplace (CC-011) ──
  capabilities(filter: {
    query?: string;
    kind?: string;
  }): Promise<{ capabilities: readonly MarketCapability[]; sources: readonly MarketSource[] }> {
    const q = new URLSearchParams();
    if (filter.query) q.set('query', filter.query);
    if (filter.kind) q.set('kind', filter.kind);
    return get(`/api/v1/capabilities?${q.toString()}`);
  },
  importSource(id: string, from: string): Promise<{ result: InstallResult }> {
    return post('/api/v1/capabilities/sources', { id, from });
  },
  sourceAction(id: string, action: 'update' | 'approve' | 'rollback'): Promise<{ result: unknown }> {
    return post(`/api/v1/capabilities/sources/${enc(id)}/${action}`, {});
  },
  removeSource(id: string): Promise<{ result: boolean }> {
    return send('DELETE', `/api/v1/capabilities/sources/${enc(id)}`);
  },
  publish(body: { folder: string; version: string; key: string }): Promise<{ result: { files: number } }> {
    return post('/api/v1/capabilities/publish', body);
  },

  // ── API explorer (CC-010) ──
  routes(): Promise<{ routes: readonly ApiRouteInfo[] }> {
    return get('/api/v1/routes');
  },
  /** Any call, as it is: the status and the text of the answer, also for an error. */
  async call(method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: headers(),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, text: await res.text() };
  },
};
