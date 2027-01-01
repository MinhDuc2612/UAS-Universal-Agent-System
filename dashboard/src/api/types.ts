/**
 * UAS dashboard — API types (CC-002).
 *
 * These mirror the UAS native API (IP-004) wire format exactly, so the
 * dashboard is guaranteed to match the server contract.
 */

/** A provider id, e.g. `anthropic`, `ollama`. */
export type UasId = string;

export interface ModelCapabilities {
  toolCalling: boolean;
  streaming: boolean;
  multimodal: boolean;
  structuredOutput: boolean;
}

export interface ModelInfo {
  id: UasId;
  name: string;
  capabilities: ModelCapabilities;
  maxContextTokens?: number;
  maxOutputTokens?: number;
  /** The provider that serves it (absent when the runtime has a single provider, not a router). */
  provider?: UasId;
  /** It runs in a cloud, although its provider is on this computer. */
  remote?: boolean;
  /** Reasoning effort levels, fastest first, when the provider lists them. */
  efforts?: readonly string[];
  /** The level the provider uses when none is chosen. */
  defaultEffort?: string;
  /** Absent: UAS finds out at the first picture. */
  makesPictures?: boolean;
}

/** USD per 1M tokens, from the config's `prices` (CC-023). */
export interface ModelPrice {
  inputPerMTokens: number;
  outputPerMTokens: number;
}

export interface StatusInfo {
  cwd: string;
  providers: readonly UasId[];
  sessions: number;
  tasks: number;
  activeTasks: number;
}

/** `GET /api/v1/hardware` — what the machine has; an absent field means "not detected". */
export interface GpuInfo {
  vendor: 'nvidia' | 'amd' | 'apple' | 'moore-threads';
  index: number;
  name: string;
  totalBytes?: number;
  usedBytes?: number;
  utilizationPct?: number;
  temperatureC?: number;
}

export interface HardwareInfo {
  memory: { kind: 'unified' | 'discrete'; totalBytes: number; freeBytes: number; gpuLimitBytes?: number };
  cpu: { model: string; cores: number; load1: number; temperatureC?: number };
  gpus: readonly GpuInfo[];
  /** Models Ollama holds in memory; absent when Ollama does not run on this machine. */
  loadedModels?: readonly { name: string; sizeBytes: number; vramBytes: number }[];
  /** The disk of the home folder. */
  storage?: { totalBytes: number; freeBytes: number };
  /** All adapters but loopback; absent until the server has two readings. */
  network?: { rxBytesPerSec: number; txBytesPerSec: number };
  /** macOS heat state, when no sensor gives °C. */
  thermal?: 'normal' | 'hot';
}

/** A number the closed notch bar can show. */
export type NotchMetric = 'cpu' | 'gpu' | 'ram' | 'disk' | 'temp' | 'net';

/** `GET /api/v1/resources`: a live snapshot of this machine's CPU and memory. */
export interface ResourceSnapshot {
  at: number;
  memory: { total: number; free: number; used: number };
  cpu: { cores: number; loadAvg: readonly [number, number, number] };
  storage?: { total: number; free: number; used: number };
}

/** `GET /api/v1/providers` details: where a provider sends data and whether it answers. */
export interface ProviderDetail {
  id: UasId;
  name?: string;
  /** A fixed model list that the Add model panel can extend. */
  curated?: boolean;
  remote: boolean;
  auth: string;
  endpoint?: string;
  /** Absent = no known endpoint to check. */
  reachable?: boolean;
}

export interface ProviderTestInput {
  providerId: UasId;
  baseUrl?: string;
  apiKey?: string;
}

export interface ProviderSaveInput extends ProviderTestInput {
  newProvider?: boolean;
  name?: string;
  models: string[];
  makeDefault?: boolean;
}

export interface ProviderSaveResult {
  ok: boolean;
  providerId: UasId;
  models: readonly string[];
  restartRequired: boolean;
}

export type ProviderCredential = 'shell' | 'envFile' | 'keychain' | 'login' | 'none' | 'not-needed' | 'cloud-cli';
export interface ProviderRow {
  external?: boolean;
  id: UasId;
  name: string;
  /** The company: rows come sorted by it. */
  group: string;
  way: 'cloud' | 'key' | 'plan' | 'key-sign-in' | 'local' | 'custom';
  kind: 'api' | 'local' | 'custom' | 'plan' | 'cloud';
  settings?: Record<string, string | string[]>;
  signIn?: { command: string; check: true };
  enabled: boolean;
  locked: boolean;
  credential: ProviderCredential;
  keyEnv?: string;
  baseUrl?: string;
  note?: string;
  /** A `key-sign-in` row whose sign-in is locked: why (the key way still works). */
  signInLocked?: string;
}

/** The bar on top of the screen while the desktop app is hidden. */
export interface NotchSettings {
  enabled: boolean;
  show: readonly string[];
  hotkey: string;
  screen: 'primary' | 'cursor';
  /** The closed bar while nothing runs. */
  bar: 'both' | 'resources' | 'limits' | 'session';
  /** The numbers on the closed bar, in this order. */
  metrics: readonly NotchMetric[];
  /** Where the user dragged the bar; null: on top. */
  at: { x: number; y: number } | null;
}

export interface SettingsInfo {
  providers: readonly ProviderRow[];
  defaultModel: string | null;
  spendingLimit: { perTaskUsd?: number };
  defaultMode: string;
  /** The modes that the policy allows for new chats. */
  modes: readonly string[];
  notch: NotchSettings;
  /** How many agents work at once, unless the user picks another number. */
  maxParallel: number;
  /** Absolute mode: blunt answers, no flattery, "I don't know" instead of guesses. */
  absolute: boolean;
  autoAdd: boolean;
  autoUse: boolean;
  autoOn: boolean;
  /** Run the project's checks after a turn changes files, and fix what fails. */
  checks: boolean;
  /** One more model call after a turn changes files: is a part of the request missing? */
  compare: boolean;
  /** The model for a fix after the checks failed twice; null: the same model, with more effort. */
  escalateModel: string | null;
  /** The fox in the chat. An older service does not send it. */
  fox?: boolean;
  /** The door for the owner's phone. `relay` works everywhere, `link` only over Tailscale. Not there: this page is on the phone. */
  phone?: { on: boolean; relay: string | null; link: string | null };
  /** Pictures in the chat. `folder`: the ComfyUI that UAS uses or found. An older service does not send it. */
  pictures?: {
    on: boolean;
    folder: string | null;
    /** Another computer may use this one, with `code`. No code: Tailscale is not on. */
    share?: boolean;
    code?: string | null;
    /** The computer that makes them for this one. */
    there?: string | null;
  };
}

export interface SubscriptionStatus {
  state: 'pending' | 'signed-in' | 'signed-out' | 'error';
  userCode?: string;
  verificationUrl?: string;
  expiresAt?: number;
  error?: string;
  note?: string;
}

export interface OllamaPullStatus {
  state: 'downloading' | 'done' | 'error';
  received: number;
  total?: number;
  error?: string;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  /** The technical part. */
  detail: string;
  /** The problem in plain words: a text key and its values. */
  key?: string;
  values?: Record<string, string | number>;
  /** `fix`: UAS does it after a yes. `route`: the page where the user solves it. */
  action?: { label: string; fix?: string; route?: string };
}

/** `GET /api/v1/cost`: used since `uas serve` started; an absent limit = no limit. */
export interface CostInfo {
  used: { costUsd: number; inputTokens: number; outputTokens: number; totalTokens: number; calls: number };
  limits: { maxCostUsd?: number; maxCalls?: number; maxTotalTokens?: number };
  /** The budget and the plans that report their use. */
  plans?: readonly { id: string; name: string; pct: number; resetsAt?: string; usageUrl?: string }[];
}

export type ApprovalDecision = 'approve' | 'deny' | 'stop';

/** A tool call waiting for the user (`GET /api/v1/approvals`). */
export interface PendingApproval {
  id: string;
  taskId?: string;
  kind: string;
  action?: string;
  target: string;
  reason: string;
  impact: string;
  createdAt: number;
}

/** `GET /api/v1/tasks`: a server task (running, waiting for approval, or finished in the last 10 minutes). */
/** `stopped` = the user stopped it (POST /api/v1/tasks/:id/stop or the approval's Stop). */
export type TaskState = 'running' | 'blocked' | 'done' | 'failed' | 'stopped';

export interface TaskInfo {
  id: string;
  task: string;
  agent?: string;
  /** The session it runs in; a new session is known when the task ends. */
  sessionId?: UasId;
  state: TaskState;
  iteration: number;
  startedAt: number;
}

export interface SessionSummary {
  id: UasId;
  createdAt: number;
  updatedAt: number;
  model?: UasId;
  messageCount: number;
  /** The first user message, cut to 120 characters. */
  title?: string;
}

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; url: string; mimeType: string }
  | { type: 'toolCall'; id: UasId; name: string; input: Record<string, unknown> }
  | { type: 'toolResult'; toolCallId: UasId; content: string; isError?: boolean };

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: readonly ContentBlock[];
}

export interface SessionDetail {
  id: UasId;
  createdAt: number;
  updatedAt: number;
  model?: UasId;
  messages: ChatMessage[];
  provenance?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface MemoryHit {
  memory: { id: UasId; title: string; kind: string; scope: string };
  score: number;
  excerpt: string;
}

export interface HealthInfo {
  status: string;
  uptime: number;
}

// ── Advanced views (CC-004 … CC-009) ─────────────────────────────────────

/** A saved agent (`/api/v1/agents`, CC-004). */
export interface AgentDefinition {
  id: string;
  name: string;
  description?: string;
  model?: string;
  profile: 'dev' | 'research' | 'review';
  systemPrompt?: string;
  maxIterations?: number;
  createdAt: number;
  updatedAt: number;
}

export type AgentInput = Omit<AgentDefinition, 'createdAt' | 'updatedAt'>;

/** A config route (`/api/v1/routing`, CC-005). */
export interface Route {
  match: string;
  provider: string;
  fallback?: { provider: string; model: string }[];
}

export interface RoutingConfig {
  defaultModel?: string;
  routes: Route[];
}

/** `active` = what this server runs with; `saved` = `~/.uas/config.json` (applies after restart). */
/** `/api/v1/eval/benchmarks` (EV-002): one model's numbers over the eval scenarios. */
export interface BenchRow {
  model: string;
  calls: number;
  errors: number;
  passed: number;
  scored: number;
  avgMs: number;
  tokensPerSec: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  firstError?: string;
  evalRun: string;
}

/** One benchmark: the rows are best first. */
export interface BenchRun {
  id: string;
  models: readonly string[];
  judge?: string;
  scenarios: readonly string[];
  startedAt: string;
  finishedAt?: string;
  status: 'running' | 'done';
  rows: readonly BenchRow[];
}

/** EV-003: one setting a Harness² proposal changes. `from` is null when it is not set. */
export interface HarnessChange {
  setting: string;
  from: unknown;
  to: unknown;
}

interface HarnessSide {
  model: string;
  passed: number;
  total: number;
}

/** EV-003: a suggested settings change, its test on the evals, and what happened to it. */
export interface HarnessProposal {
  id: string;
  at: string;
  reason: string;
  source: string;
  changes: readonly HarnessChange[];
  status: 'proposed' | 'tested' | 'failed-test' | 'applied' | 'rejected' | 'rolled-back';
  testing?: boolean;
  test?: { before: HarnessSide; after: HarnessSide; regressions: readonly string[] };
  error?: string;
  backup?: string | null;
  verify?: { passed: number; total: number; regressions: readonly string[] };
}

export interface RoutingInfo {
  active: RoutingConfig;
  saved: RoutingConfig;
}

/** `/api/v1/project` (CC-006). `git` is null outside a git repo. */
export interface ProjectInfo {
  cwd: string;
  name: string;
  git: {
    branch: string;
    worktrees: { path: string; head?: string; branch?: string; detached?: boolean }[];
  } | null;
  sessions: number;
  tasks: number;
}

/** Workflows (CC-007). */
export type WorkflowStageInput =
  { kind: 'fanOut'; tasks: string[]; maxConcurrency?: number } | { kind: 'gate'; name: string; proposal?: string };

export interface WorkflowSpec {
  name: string;
  stages: WorkflowStageInput[];
  agent?: string;
  model?: string;
  /** Pick the best model for each step, inside the user's spending limits. */
  autoModel?: boolean;
}

/** A workflow that runs in a chat: the user types `/command`. */
export interface ChatWorkflow {
  command: string;
  name: string;
  stages: WorkflowStageInput[];
  agent?: string;
}

export type WorkflowStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'rejected' | 'stopped';

export interface WorkflowStage {
  id: string;
  kind: 'fanOut' | 'gate';
  label: string;
  state: 'pending' | 'running' | 'waiting' | 'done' | 'failed' | 'approved' | 'rejected';
  results?: { task: string; ok: boolean; output: string; error?: string; model?: string }[];
}

export interface Workflow {
  id: string;
  name: string;
  status: WorkflowStatus;
  createdAt: number;
  updatedAt: number;
  stages: WorkflowStage[];
  gate?: { stageId: string; name: string; proposal: string };
  error?: string;
  interrupted?: true;
}

/** A memory in the vault list (no body; CC-008). */
export interface MemoryEntry {
  id: string;
  title: string;
  kind: string;
  scope: string;
  status: 'active' | 'superseded' | 'rejected';
  supersededBy?: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface MemoryRead {
  memory: MemoryEntry & { body: string };
  status: MemoryEntry['status'];
  supersededBy?: string;
}

export interface MemoryInput {
  title: string;
  body: string;
  kind?: string;
  scope?: string;
  tags?: string[];
}

/** A traced run (`/api/v1/runs`, CC-009). */
export interface RunSummary {
  id: string;
  note: string;
  state: string;
  startedAt?: string;
  updatedAt?: string;
  events: number;
  toolCalls: number;
  risks: number;
}

export interface TraceEvent {
  seq: number;
  ts: string;
  runId: string;
  kind: string;
  actor?: string;
  data: Record<string, unknown>;
}

export interface PermissionRule {
  name: string;
  effect: 'allow' | 'deny';
  kind: string;
  match?: string;
  actions?: string[];
  requiresApproval?: boolean;
}

/** `/api/v1/permissions`: the policy every tool call goes through. */
export interface PermissionsInfo {
  layers: { name: string; rules: PermissionRule[] }[];
  resourceLimits: { maxCostUsd?: number; maxCalls?: number; maxTotalTokens?: number };
  protectedConfigs: string[];
  gatedOps: string[];
  delegation: Record<string, unknown>;
}

// ── CC-012: organization + team management ────────────────────────────────
export type Role = 'viewer' | 'service-account' | 'developer' | 'admin';

export interface OrgUser {
  id: string;
  name: string;
  email?: string;
  kind: 'human' | 'service';
  role: Role;
  orgId: string;
  disabled: boolean;
}

export interface OrgTeam {
  id: string;
  orgId: string;
  name: string;
  members: string[];
}

export interface AuditEntry {
  seq: number;
  ts: string;
  actor?: string;
  action: string;
  target?: string;
  outcome?: string;
}

export interface KillState {
  engaged: boolean;
  by?: string;
  at?: string;
  reason?: string;
}

export interface OrgPolicyBundle {
  version: number;
  issuedAt: string;
  policy: Record<string, unknown>;
}

export interface SpendRow {
  calls: number;
  costUsd: number;
}

export interface CostReport {
  limits: { maxCostUsd?: number; maxCalls?: number; maxTotalTokens?: number };
  used: { costUsd: number; calls: number; totalTokens: number };
  users: (SpendRow & { actor: string; name: string; inputTokens: number; outputTokens: number })[];
  teams: (SpendRow & { id: string; name: string; tokens: number })[];
}

/** A work item from `uas work` (ECC control pane parity). */
export interface WorkItem {
  id: string;
  title: string;
  status: string;
  source: string;
  url?: string;
  priority?: string;
  owner?: string;
  updatedAt: string;
}

// ── Marketplace (CC-011) ──

/** A capability this server loaded. `blocked` says why a run may not use it. */
export interface MarketCapability {
  id: string;
  name: string;
  kind: string;
  source: string;
  description: string;
  version: string;
  license: string;
  blocked?: string;
}

export interface SourceVersion {
  version: string;
  signed: boolean;
  installedAt: string;
}

/** An imported source folder (`uas capability install`). */
export interface MarketSource {
  id: string;
  from: string;
  current?: SourceVersion;
  previous?: SourceVersion;
  quarantined?: SourceVersion & { reason?: string };
  blocked?: string;
}

export interface InstallResult {
  state: 'installed' | 'unchanged' | 'quarantined' | 'refused';
  id: string;
  version: string;
  signed: boolean;
  reason?: string;
  check?: { problems: readonly string[]; warnings: readonly string[] };
}

// ── API explorer (CC-010) ──

/** One API route; `allowed` says if this tab's role may call it. */
export interface ApiRouteInfo {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  summary: string;
  body?: Record<string, unknown>;
  permission: string;
  allowed: boolean;
}

/** EV-004: totals over the run traces (`GET /api/v1/observability`). */
export interface TraceTotals {
  runs: number;
  failed: number;
  failureRate: number;
  costUsd: number;
  tools: readonly { tool: string; calls: number; failures: number; failureRate: number }[];
  models: readonly { model: string; runs: number; failed: number; failureRate: number; costUsd: number }[];
  agents: readonly { agent: string; runs: number; tokens: number; costUsd: number }[];
}

export type TraceFilter = Partial<Record<'model' | 'state' | 'agent', string>>;
