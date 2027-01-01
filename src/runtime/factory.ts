/**
 * UAS — Runtime composition (M8).
 *
 * A single factory that wires the core runtime together: storage, context
 * manager, tool executor, session/task stores, task lifecycle, and the agent
 * loop. The native API server (IP-004), the CLI (CC-001), and the MCP server
 * (IP-003) all build on this so they share one composition.
 *
 * The inference engine is injected so the runtime works headless with any
 * `InferenceEngine` (a provider adapter, the model router, or a mock in tests).
 * `buildProviderRouter` constructs a real `ModelRouter` from layered config for
 * production use.
 */
import { say } from '../control/messages/index.js';
import { join, relative, resolve } from 'node:path';
import type { BudgetLimits, BudgetUsage } from '../infrastructure/resource-cost/budget.js';
import { homedir } from 'node:os';
import { loadConfig, type UasConfig } from '../infrastructure/config/index.js';
import { createStorage, type StorageBackend } from './storage/index.js';
import { ABSOLUTE_MODE, CONTEXT_PROFILES, ContextManager, type ContextManagerOptions } from './context-manager.js';
import {
  BUILTIN_TOOLS,
  ToolExecutor,
  ToolSubsetExecutor,
  type Approver,
  type Executor,
  type Tool,
  type ToolResult,
  failureOf,
} from './tool-executor.js';
import { SessionStore, TaskStore } from './state.js';
import { TaskLifecycle } from './task-lifecycle.js';
import { AgentLoop, type AgentResult, type InferenceEngine, type IterationInfo, type Pace } from './agent-loop.js';
import { MemoryVault } from './memory/vault.js';
import { AgentStore } from './agents.js';
import { isProviderOn, providerKey } from './provider-switches.js';
import type { PermissionRule } from '../security/permissions.js';
import { CopilotAdapter, CopilotRuntime } from '../intelligence/providers/copilot.js';
import { AuditLog, defaultAuditDir } from '../security/audit-log.js';
import { createPolicyEngine, PolicyFileSchema, type PolicyEngine } from '../security/policy-engine.js';
import { DlpFilter } from '../security/dlp.js';
import { isLocalDestination, ResidencyGuard, urlOrigin } from '../security/residency.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { RunObserver } from '../infrastructure/observability/observer.js';
import { TracingExecutor } from '../infrastructure/observability/tracing-executor.js';
import { ApiKeyAuth } from '../intelligence/providers/auth.js';
import { CloudCredential } from '../intelligence/providers/cloud-credential.js';
import {
  CloudProvider,
  cloudModels,
  azureAdapter,
  bedrockAdapter,
  bedrockBase,
  vertexAdapter,
  vertexHost,
} from '../intelligence/providers/cloud.js';
import type { FetchFn } from '../intelligence/providers/http.js';
import { DEFAULT_BASE_URL as ANTHROPIC_URL } from '../intelligence/providers/anthropic.js';
import { DEFAULT_BASE_URL as OPENAI_URL } from '../intelligence/providers/openai.js';
import { OpenAIResponsesAdapter } from '../intelligence/providers/openai-responses.js';
import { DEFAULT_BASE_URL as OLLAMA_URL, goesToCloud } from '../intelligence/providers/ollama.js';
import { DEFAULT_BASE_URL as GEMINI_URL } from '../intelligence/providers/gemini.js';
import { KeyProviderAdapter } from '../intelligence/providers/key-provider.js';
import { CLOUDS, cloudIds, configuredCloud, cloudProblem, PLANNED_CLOUDS } from './cloud-settings.js';
import { KEY_PRESETS, UAS_PROVIDER, type KeyPreset } from '../intelligence/providers/presets.js';

import { homeTools, HostShell, Sandbox, type SandboxBackend, SeatbeltSandbox } from '../security/sandbox.js';
import { FileClassifier, classifiedLeaks, registerClassifier } from '../security/classification.js';
import { KillSwitch } from '../security/kill-switch.js';
import { AlertCenter, alertChannels } from '../security/alerts.js';
import { Notifier, notificationChannels } from '../infrastructure/notifications/index.js';
import { orgPolicyLayer } from '../security/org-policy.js';
import {
  chatGuide,
  answerCalls,
  contextMessages,
  lessonsFor,
  projectNotes,
  agentIndex,
  agentTool,
  bestSkill,
  SKILL_INLINE_MAX,
  skillIndex,
  skillTool,
  type ChatHooks,
} from './chat-run.js';
import { APPROVAL_MODES, safeOrigin, type ApprovalMode } from '../security/approval-mode.js';
import { scanLicenses } from '../security/license-scan.js';
import { ArtifactStore } from '../engineering/artifacts.js';
import { GitOps, WorktreeManager, type AgentWorktree } from '../engineering/git.js';
import { provenanceFor, recordProvenance } from '../engineering/provenance.js';
import { ReviewGate } from '../engineering/review.js';
import { SiemExporter } from '../infrastructure/siem.js';
import type {
  ChatRequest,
  ChatResponse,
  ContentBlock,
  ModelInfo,
  ProviderAdapter,
  UasId,
  UsageStats,
} from '../intelligence/providers/interface.js';
import { browserTool, playwrightInstalled } from './browser-tool.js';
import {
  AnthropicAdapter,
  CustomEndpointAdapter,
  GeminiAdapter,
  ModelRouter,
  OllamaAdapter,
  OpenAIAdapter,
} from '../intelligence/providers/index.js';
import { DEFAULT_MODEL } from '../intelligence/providers/router.js';
import { hasEffort } from '../intelligence/providers/effort.js';
import { ModelHub, OllamaEngine } from '../intelligence/model-hub/index.js';
import { TeamCache, withTeamCache } from '../intelligence/team-cache.js';
import type { Role } from '../security/identity.js';
import { formatBytes, DEFAULT_FIT_OVERHEAD } from '../intelligence/model-hub/hardware.js';
import { lowEndProfile, pickModel, type LowEndProfile } from '../intelligence/model-hub/low-end.js';
import { KnowledgeBase } from '../intelligence/knowledge/index.js';
import { PromptManager } from '../intelligence/prompts/index.js';
import { createCompatibilityEngine, type CompatibilityEngine } from '../interop/compatibility.js';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { markUsed } from '../ecosystem/store/auto.js';
import { HooksEngine } from '../infrastructure/hooks/index.js';
import { HookedExecutor } from '../infrastructure/hooks/hooked-executor.js';
import { dryRun, withMocks, type Mocks } from './simulation.js';
import { CapabilityRegistry } from '../ecosystem/registry.js';
import { createEccAdapter, eccManifest } from '../ecosystem/adapters/ecc.js';
import { importCapabilities } from '../ecosystem/importer.js';
import { InheritedContent, type ProfileName } from '../ecosystem/inherited.js';
import { bindEccHooks } from '../ecosystem/ecc-hooks.js';
import { CapabilityStore } from '../ecosystem/lifecycle.js';
import { TREE as STORE_TREE } from '../ecosystem/store/detect.js';
import { parseJsonReply, runWorkflow as runWorkflowScript } from '../ecosystem/workflow-runner.js';
import { PluginHost } from '../interop/plugins/index.js';
import { closeMcp, connectHttpMcp, connectMcp, type McpConnection } from '../interop/mcp/servers.js';
import { SecretStore, loadMasterKey } from '../security/secrets.js';
import { KeychainTokenStore, type CommandRunner, type TokenStore } from '../security/token-store.js';
import {
  BUILTIN_SUBSCRIPTIONS,
  builtinSubscriptions,
  PlanQuota,
  SubscriptionAuth,
  SubscriptionProvider,
  disabledReason,
  type QuotaLimit,
  type SubscriptionAdapter,
} from '../intelligence/providers/subscription.js';
import { slashes } from '../security/programs.js';

/** The UAS version reported by the runtime (used by the compatibility engine). */
export const UAS_VERSION = '0.5.6';

/** A streaming progress event emitted while a task runs. */
export type RuntimeEvent =
  | {
      readonly type: 'iteration';
      readonly iteration: number;
      /** The run's session: known from the first iteration, before any approval wait. */
      readonly sessionId?: UasId;
      readonly toolCalls: readonly string[];
      /** Assistant text produced in this iteration (may be empty). */
      readonly text: string;
      readonly usage: UsageStats;
      readonly costUsd: number;
      readonly pace?: Pace | undefined;
    }
  | { readonly type: 'result'; readonly result: AgentResult };

export interface RunTaskOptions {
  readonly chat?: boolean;
  /** A turn of a live chat. */
  readonly live?: ChatHooks | undefined;
  readonly approvalMode?: ApprovalMode;
  /** The task prompt. */
  readonly task: string;
  /** IN-013: images that go with the task (image blocks, `data:` URLs). */
  readonly images?: readonly ContentBlock[] | undefined;
  /** Model id to request. */
  readonly model?: UasId | undefined;
  /** Reasoning effort, one of the model's `efforts`. */
  readonly effort?: string | undefined;
  /** Continue an existing session (created on demand when omitted). */
  readonly sessionId?: UasId | undefined;
  /** Hard cap on loop iterations. */
  readonly maxIterations?: number | undefined;
  /** Streaming progress callback (SSE/WS). */
  readonly onEvent?: ((event: RuntimeEvent) => void) | undefined;
  /** Trace id: the trace is `<cwd>/.uas/traces/<runId>.jsonl` (the API server passes the task id). Random by default. */
  readonly runId?: UasId | undefined;
  /**
   * Executor override for this run (e.g. an editor adapter's per-session
   * executor that routes approvals to the editor). Defaults to the runtime's.
   */
  readonly executor?: Executor | undefined;
  /** Cancellation signal; an aborted run stops with `stopReason: 'cancelled'`. */
  readonly signal?: AbortSignal | undefined;
  /**
   * Saved agent id (CC-004): its model, profile, prompt and iteration cap apply.
   * Or an imported agent (SE-001, e.g. `ecc:code-reviewer`): its prompt and tool list apply.
   * Explicit options win.
   */
  readonly agent?: string | undefined;
  /** Context profile (SE-007). An imported ECC context of the same name supplies its prompt. */
  readonly profile?: ProfileName | undefined;
  /** Imported skills to load into the system prompt (SE-003), e.g. `ecc:tdd-workflow`. */
  readonly skills?: readonly string[] | undefined;
  /** Imported rule packs to apply to the system prompt (SE-004), e.g. `ecc:common`. */
  readonly rules?: readonly string[] | undefined;
  /** Who started the run (server mode: the signed-in user id); recorded on audit entries. */
  readonly actor?: string | undefined;
  /** IF-014/IN-018: the caller's tenant (org id) and role, for tenant-scoped caching. */
  readonly tenant?: string | undefined;
  readonly role?: Role | undefined;
  /**
   * RT-008: run in an isolated git worktree. On completion the work is
   * committed (with provenance trailers), reviewed when high-risk (SG-023),
   * merged back, and the worktree removed. Ignored outside a git repo.
   * `{ id }`: work in this worktree, which exists already. It is committed, and stays.
   */
  readonly worktree?: boolean | { readonly id: string } | undefined;
  /** EV-001: the tools work in this folder (an eval's temp copy), not the project. No worktree. */
  readonly folder?: string | undefined;
  /**
   * RT-013: the real model and loop, but nothing changes: file reads run,
   * other tool calls are checked and described, not run. No hooks and no
   * worktree; the session and trace are still saved (replay them).
   */
  readonly dryRun?: boolean | undefined;
  /** RT-013: canned answers for some tools, which then do not run (see `parseMocks`). */
  readonly mocks?: Mocks | undefined;
}

/** Options for running an imported workflow (SE-006). */
export interface WorkflowRunOptions {
  /** Model for the workflow's agents. */
  readonly model?: UasId;
  /** Progress lines from the script's `log()`. */
  readonly log?: (message: string) => void;
  /** Max agents at once. Default 4. */
  readonly concurrency?: number;
}

/** The composed runtime surface shared by the API, CLI, and MCP server. */
export interface UasRuntime {
  readonly copilot?: CopilotRuntime;
  readonly config: UasConfig;
  readonly cwd: string;
  readonly storage: StorageBackend;
  readonly sessions: SessionStore;
  readonly tasks: TaskStore;
  readonly lifecycle: TaskLifecycle;
  readonly executor: ToolExecutor;
  readonly memory: MemoryVault;
  /** Saved agents (CC-004). */
  readonly agents: AgentStore;
  /** The permission/policy engine every tool call goes through (SG-004). */
  readonly policy: PolicyEngine;
  /** The append-only audit log (SG-012) every governed action is recorded in. */
  readonly audit: AuditLog;
  /** SG-016: the machine-wide emergency stop every run registers with. */
  readonly killSwitch: KillSwitch;
  /** SG-013: this project's file classification. */
  readonly classifier: FileClassifier;
  /** SG-015: security alerts (forbidden transmissions, export failures). */
  readonly alerts: AlertCenter;
  /** SE-008: git operations on the project repo. */
  readonly git: GitOps;
  /** RT-008: per-agent worktrees. */
  readonly worktrees: WorktreeManager;
  /** SE-008: versioned artifacts (reports, patches, diagrams). */
  readonly artifacts: ArtifactStore;
  /** SG-023: second-model review for high-risk changes. */
  readonly reviewGate: ReviewGate;
  /** IN-018: the permission-aware team cache (config `cache.team`), if on. */
  readonly teamCache: TeamCache | undefined;
  /** Run a task headless through the agent loop. */
  runTask(options: RunTaskOptions): Promise<AgentResult>;
  /** All registered provider ids (in router fallback order). */
  listProviders(): readonly UasId[];
  /** All models across registered providers. */
  listModels(): Promise<readonly ModelInfo[]>;
  /** Provider id to the reason it gave no models, the last time they were listed. */
  listProblems(): Readonly<Record<UasId, string>>;
  /** Reload provider configuration without dropping runs or the inference wrappers. */
  reloadProviders(config: UasConfig): void;
  /** Use the sources, plugins and MCP servers of `config` from the next run on. A run that is going keeps its own. */
  reloadContent(config: UasConfig): Promise<void>;
  /** One plain model call, inside the budget: no tools, no session. For summaries. */
  infer(request: ChatRequest): Promise<ChatResponse>;
  /** One tool call under an approval mode, e.g. a command the user typed in a chat. */
  runTool(
    name: string,
    input: Record<string, unknown>,
    options: { mode: ApprovalMode; grants: Set<string>; signal?: AbortSignal }
  ): Promise<ToolResult>;
  /** Undefined when a mode can be used here; else why not. */
  modeProblem(mode: ApprovalMode, worktree: boolean): 'policy' | 'isolation' | undefined;
  /** Calls, tokens and cost used since this runtime started, and the policy limits (absent = no limit). */
  usage(): {
    readonly used: BudgetUsage;
    readonly limits: BudgetLimits;
    /** CC-012: spend per actor since the runtime started. */
    readonly byActor: readonly {
      actor: string;
      calls: number;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
    }[];
  };
  /**
   * Re-read policy files (user, project, org) into the running policy engines (SG-017).
   * The org policy is one file for the machine, so this reloads every live runtime in
   * the process (a server's workspace runtimes too), not only this one.
   */
  reloadPolicy(): void;
  /** The Local Model Hub (IN-010): manage local models across engines. */
  readonly modelHub: ModelHub;
  /** The knowledge base (IN-011): ingest + hybrid search + RAG over local docs. */
  readonly knowledge: KnowledgeBase;
  /** The prompt manager (IN-012): versioned templates + rendering + testing + injection detection. */
  readonly prompts: PromptManager;
  /** The capability compatibility engine (IP-010): models × editors × runtime × versions, gaps surfaced. */
  readonly compat: CompatibilityEngine;
  /** The inference engine (budgeted) — used for RAG `ask` and other model calls. */
  readonly engine: InferenceEngine;
  /** Lifecycle hooks (IF-003), fired around runs and tool calls. Plugins and ECC hooks register here. */
  readonly hooks: HooksEngine;
  /** Installed capability sources (EC-008, EC-012): install, update, approve, roll back. */
  readonly capabilities: CapabilityStore;
  /** Imported content (SE-001–SE-007), loaded on first use from `ecc.root` and installed sources. Undefined when there is none. */
  inherited(): Promise<InheritedContent | undefined>;
  /** Run an imported workflow (SE-006) with `args`. Resolves to what the workflow returns. */
  runWorkflow(ref: string, args: unknown, options?: WorkflowRunOptions): Promise<unknown>;
  /** Plugins (IP-011): only ids in `plugins.enabled` load, on first use or `plugins.load()`. */
  readonly plugins: PluginHost;
  /** Low-end mode (IN-019), decided once from the hardware and config `lowEnd`. */
  readonly lowEnd: LowEndProfile;
  /** Close the storage backend and release resources. */
  close(): void;
}

export interface RuntimeOptions {
  /** The inference engine (provider adapter, router, or mock). */
  readonly provider: InferenceEngine;
  /** Working directory / project root. Defaults to `process.cwd()`. */
  readonly cwd?: string;
  /** Layered config. Loaded from `cwd` when omitted. */
  readonly config?: UasConfig;
  /** Storage backend. Built from config when omitted. */
  readonly storage?: StorageBackend;
  /** Tool executor. Built from `cwd` when omitted. */
  readonly executor?: ToolExecutor;
  /** Context manager options (profile, budget). */
  readonly context?: ContextManagerOptions;
  /** Permission rules for the executor. Defaults to an open local policy. */
  readonly permissions?: readonly PermissionRule[];
  /** Sandbox isolation backend for the executor. */
  readonly sandboxBackend?: SandboxBackend;
  /** Memory vault root. Defaults to `<homeDir>/memory`. */
  readonly memoryRoot?: string;
  /** Audit log (SG-012). Defaults to `<cwd>/.uas/audit/audit.jsonl`. */
  readonly audit?: AuditLog;
  /** Asks the user about approval-required tool calls (e.g. a write to package.json). None → denied. */
  readonly approver?: Approver;
  /** SG-016 kill switch. Defaults to the one in the UAS home dir. */
  readonly killSwitch?: KillSwitch;
  /** Reads a `uas secrets` value for an MCP server. Defaults to the secrets store in the UAS home dir. */
  readonly readSecret?: (name: string) => Promise<string | undefined>;
}

type McpServerConfig = UasConfig['mcp']['servers'][string];

/**
 * Start the MCP servers of the user's own config (ECC `mcp-configs` parity).
 * A server whose secret is missing, or that does not start or answer, is
 * left out with one line on stderr; the run goes on without its tools.
 */
export async function startMcpServers(
  servers: readonly (readonly [string, McpServerConfig])[],
  cwd: string,
  config: UasConfig,
  audit: AuditLog,
  readSecret?: (name: string) => Promise<string | undefined>
): Promise<McpConnection[]> {
  let store: Promise<SecretStore> | undefined;
  const secret =
    readSecret ??
    (async (name: string): Promise<string | undefined> => {
      const home = resolveHomeDir(config);
      store ??= loadMasterKey({ homeDir: home, keychain: new KeychainTokenStore() }).then(
        (key) => new SecretStore({ path: join(home, 'secrets.json'), key, actor: 'mcp', audit })
      );
      return (await store).get(name, { scopes: ['user'] });
    });
  const values = async (
    raw: Readonly<Record<string, string | { secret: string }>>
  ): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'string') {
        out[key] = value;
        continue;
      }
      const found = await secret(value.secret).catch(() => undefined);
      if (found === undefined) throw new Error(`needs secret "${value.secret}" (uas secrets set ${value.secret})`);
      out[key] = found;
    }
    return out;
  };
  // Web servers: only the URLs in this config, and every call leaves through DLP.
  const fetch = guardedFetch(
    new ResidencyGuard({ allowedEndpoints: servers.flatMap(([, s]) => ('url' in s ? [s.url] : [])), audit }),
    new DlpFilter({ policy: { actions: { secret: 'block', ssn: 'block', ...config.dlp } }, audit })
  );
  const started = await Promise.all(
    servers.map(async ([name, server]) => {
      try {
        const connection =
          'url' in server
            ? await connectHttpMcp({ name, url: server.url, headers: await values(server.headers) }, fetch)
            : await connectMcp(
                {
                  name,
                  command: server.command,
                  args: server.args,
                  env: Object.entries(await values(server.env)).map(([n, value]) => ({ name: n, value })),
                },
                cwd
              );
        if (connection === undefined) throw new Error('did not start or answer');
        return connection;
      } catch (err) {
        process.stderr.write(`MCP server "${name}" ${(err as Error).message}; its tools are left out.\n`);
        return undefined;
      }
    })
  );
  return started.filter((c): c is McpConnection => c !== undefined);
}

/**
 * An open local policy for CLI/API use: file read/write, tool, and command
 * operations are allowed within the project root. The API binds localhost and
 * the CLI runs as the user, so this is the intended trust boundary. (The
 * default-deny `defaultPolicy()` is for untrusted contexts.)
 */
export function openLocalPolicy(): PermissionRule[] {
  return [
    { name: 'allow-files', effect: 'allow', kind: 'file' },
    { name: 'allow-tools', effect: 'allow', kind: 'tool' },
    { name: 'allow-commands', effect: 'allow', kind: 'command' },
  ];
}

/** Absolute UAS home dir from config (`~` expanded). */
export function resolveHomeDir(config: UasConfig): string {
  const dir = config.homeDir;
  if (dir === '~/.uas' || dir.startsWith('~')) return join(homedir(), dir.slice(1));
  return resolve(dir);
}

/**
 * The permission engine the runtime enforces (SG-004): the base `rules` plus
 * `~/.uas/policy.json` and `<cwd>/.uas/policy.json`, most restrictive wins (a
 * project file can only tighten). Protected config writes need approval.
 */
export function runtimePolicy(
  cwd: string,
  config: UasConfig,
  rules: readonly PermissionRule[],
  audit?: AuditLog,
  classify?: (path: string) => string
): PolicyEngine {
  // SG-017: the signed org policy (when installed) is one more layer; most restrictive wins.
  const org = orgPolicyLayer(resolveHomeDir(config), config.orgPolicy.publicKey);
  return createPolicyEngine({
    cwd,
    globalDir: resolveHomeDir(config),
    layers: [
      ...(org !== undefined ? [org] : []),
      { name: 'runtime', policy: PolicyFileSchema.parse({ permissions: rules }) },
    ],
    ...(audit !== undefined ? { audit } : {}),
    ...(classify !== undefined ? { classify } : {}),
  });
}

/**
 * The fetch every model adapter uses (IN-017 + SG-011): the destination must
 * be local or an endpoint the user configured, and a call that leaves the
 * machine goes through the DLP filter first.
 */
export function guardedFetch(residency: ResidencyGuard, dlp: DlpFilter, inner: FetchFn = fetch): FetchFn {
  return async (url, init) => {
    // The user of the run making this call (SG-015 alerts name who tried to send data).
    const actor = runContext.getStore()?.actor;
    const who = actor !== undefined ? { actor } : {};
    const decision = residency.checkOutbound(url, who);
    if (!decision.allowed) throw { code: 'unknown', message: decision.reason, retryable: false };
    if (init?.body === undefined) return inner(url, init);
    // Ollama on this computer passes a cloud model's messages on: they leave the machine too.
    if (isLocalDestination(url) && !(await goesToCloud(url, init.body, inner))) return inner(url, init);
    const body: unknown = JSON.parse(init.body);
    // SG-013: text from a secret (or confidential) file never leaves the machine.
    const leaks = classifiedLeaks(body, urlOrigin(url) ?? url, actor);
    if (leaks.length > 0) {
      throw {
        code: 'unknown',
        retryable: false,
        message:
          `Blocked a call to ${urlOrigin(url) ?? url}: the conversation quotes classified files ` +
          `(${leaks.map((l) => `${l.path}: ${l.level}`).join(', ')}). Use a local model for this work.`,
      };
    }
    const result = dlp.checkOutbound(body, { destination: urlOrigin(url) ?? url, ...who });
    if (result.blocked) {
      const kinds = [...new Set(result.findings.map((f) => f.category).filter((c) => dlp.actionFor(c) === 'block'))];
      throw {
        code: 'unknown',
        retryable: false,
        message:
          `DLP blocked a call to ${urlOrigin(url) ?? url}: the conversation holds ${kinds.join(', ')}. ` +
          'Remove it, use a local model, or change "dlp" in ~/.uas/config.json.',
      };
    }
    return inner(url, result.decision === 'redact' ? { ...init, body: JSON.stringify(result.value) } : init);
  };
}

/** One alert center + SIEM export per audit log (workspace runtimes share the server's log). */
const watchers = new WeakMap<AuditLog, { alerts: AlertCenter; users: number; stop: () => void }>();

function securityWatchers(audit: AuditLog, config: UasConfig, cwd: string): { alerts: AlertCenter; stop: () => void } {
  let w = watchers.get(audit);
  if (w === undefined) {
    const alerts = new AlertCenter({
      audit,
      channels: alertChannels(config.alerts.channels, join(cwd, '.uas', 'alerts.jsonl')),
    });
    const stopAlerts = alerts.watch();
    const stopNotify = new Notifier({ audit, channels: notificationChannels(config.notifications.channels) }).watch();
    const stopSiem =
      config.siem.length > 0 ? new SiemExporter({ targets: config.siem, alerts }).watch(audit) : () => undefined;
    w = {
      alerts,
      users: 0,
      stop: () => {
        stopAlerts();
        stopNotify();
        stopSiem();
      },
    };
    watchers.set(audit, w);
  }
  const entry = w;
  entry.users += 1;
  let stopped = false;
  return {
    alerts: entry.alerts,
    stop: () => {
      if (stopped) return;
      stopped = true;
      entry.users -= 1;
      if (entry.users === 0) {
        entry.stop();
        watchers.delete(audit);
      }
    },
  };
}

/** Who a run acts for, visible to the model fetch deep below the agent loop. */
export const runContext = new AsyncLocalStorage<{
  readonly actor?: string;
  readonly tenant?: string;
  readonly role?: Role;
  readonly costAtStart?: number;
  readonly perTaskUsd?: number;
}>();

/**
 * IF-008: refuse a model call once a `resourceLimits` limit from policy.json
 * is reached, and count each call after it returns. Cost comes from the
 * router's price table (local and unpriced models cost 0). The budget lives as
 * long as the runtime: one `uas run`, or the life of a server.
 */
/** CC-012 cost report rows: spend per actor (server mode: user id; local runs: "local"). */
export type SpendByActor = Map<string, { calls: number; inputTokens: number; outputTokens: number; costUsd: number }>;

/** The user's own limit stopped a call. */
class BudgetError extends Error {
  readonly code = 'budget';
}

function withBudget(provider: InferenceEngine, policy: PolicyEngine, byActor?: SpendByActor): InferenceEngine {
  const spent = (): number => (provider instanceof ModelRouter ? provider.totalCostUsd() : 0);
  let counted = spent();
  const before = (calls = 1): void => {
    const check = policy.checkResource({ calls });
    if (!check.allowed) throw new BudgetError(`Budget limit reached (policy.json): ${check.reasons.join('; ')}`);
    const budget = runContext.getStore();
    if (budget?.perTaskUsd !== undefined && spent() - (budget.costAtStart ?? 0) >= budget.perTaskUsd) {
      throw new BudgetError(`Task spending limit of $${budget.perTaskUsd} reached. Increase it in Settings.`);
    }
  };
  const after = (response: ChatResponse): void => {
    const total = spent();
    policy.consumeResource({
      calls: 1,
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      costUsd: total - counted,
    });
    if (byActor) {
      const who = runContext.getStore()?.actor ?? 'local';
      const row = byActor.get(who) ?? { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
      row.calls += 1;
      row.inputTokens += response.usage.inputTokens;
      row.outputTokens += response.usage.outputTokens;
      row.costUsd += total - counted;
      byActor.set(who, row);
    }
    counted = total;
  };
  const beforeRetry = (): void => {
    before(2);
    policy.consumeResource({ calls: 1 });
  };
  const stream =
    provider instanceof ModelRouter
      ? (request: ChatRequest) => provider.chatStream(request, beforeRetry)
      : provider.chatStream?.bind(provider);
  return {
    async chat(request) {
      before();
      const response = await (provider instanceof ModelRouter
        ? provider.chat(request, beforeRetry)
        : provider.chat(request));
      after(response);
      return response;
    },
    ...(stream !== undefined
      ? {
          async *chatStream(request: ChatRequest) {
            before();
            for await (const event of stream(request)) {
              if (event.type === 'done') after(event.response);
              yield event;
            }
          },
        }
      : {}),
  };
}

const TASK_RETRY_WAITS_MS = [2_000, 8_000, 20_000, 45_000];

/** SE-011 strict mode: longest a sandboxed command may run. */
const STRICT_TIMEOUT_MS = 60_000;

const DEFAULT_ENDPOINTS: Readonly<Record<string, string>> = {
  anthropic: ANTHROPIC_URL,
  openai: OPENAI_URL,
  ollama: OLLAMA_URL,
  gemini: GEMINI_URL,
  [UAS_PROVIDER.id]: UAS_PROVIDER.baseUrl,
  ...Object.fromEntries(KEY_PRESETS.map((p) => [p.id, p.baseUrl])),
};

/** Provider ids handled by a dedicated adapter or a key preset (not a user custom endpoint). */
const BUILTIN_PROVIDERS: ReadonlySet<string> = new Set([
  ...cloudIds,
  ...Object.keys(PLANNED_CLOUDS),
  'anthropic',
  'openai',
  'ollama',
  'gemini',
  ...KEY_PRESETS.map((p) => p.id),
]);

/** `<id>-client` is the keychain record of an issued OAuth client (e.g. `chatgpt-client`), so no id may end in it. */
export const isReservedClientId = (id: string): boolean => id.endsWith('-client');

/** A provider or plan id that belongs to a built-in adapter: a custom endpoint may not reuse it. */
export const isBuiltinId = (id: string): boolean =>
  BUILTIN_PROVIDERS.has(id) || BUILTIN_SUBSCRIPTIONS.some((a) => a.id === id);

/**
 * Why a new custom endpoint may not take this id (undefined = it may): built-in ids, reserved `-client` ids and
 * configured plan ids all name something else. The one rule for both custom-provider forms.
 */
export function customProviderIdProblem(
  id: string,
  config: { readonly subscriptions?: Readonly<Record<string, unknown>> | undefined }
): { readonly status: 400 | 409; readonly error: string } | undefined {
  if (isBuiltinId(id)) return { status: 400, error: `"${id}" is a built-in provider id; use another id` };
  if (isReservedClientId(id))
    return { status: 400, error: `"${id}" ends in -client, which is reserved; use another id` };
  if (config.subscriptions?.[id] !== undefined) return { status: 409, error: 'That id is already a plan' };
  return undefined;
}

/** The endpoint a provider talks to: its `baseUrl` in config, else the built-in default (unknown id → undefined). */
export function providerEndpoint(config: UasConfig, id: string): string | undefined {
  const baseUrl = (config.providers as Record<string, Record<string, unknown> | undefined>)[id]?.['baseUrl'];
  return typeof baseUrl === 'string' ? baseUrl : DEFAULT_ENDPOINTS[id];
}

/**
 * IN-019: the context cap for one model on this machine. A local model's memory grows with its
 * context, so a low-end machine caps it. A cloud model uses no memory here: no cap.
 */
export function lowEndContextCap(
  profile: LowEndProfile,
  router: ModelRouter | undefined,
  config: UasConfig,
  model: string
): number | undefined {
  const cap = profile.maxContextTokens;
  if (cap === undefined || router === undefined) return cap;
  try {
    const local = router.providersFor(model).some((id) => {
      const url = providerEndpoint(config, id);
      return url !== undefined && isLocalDestination(url);
    });
    return local ? cap : undefined;
  } catch {
    return cap; // No provider for this model: the run itself reports it.
  }
}

/** Config route match: `/regex/` or a model id prefix. */
function toMatcher(match: string): RegExp | string {
  if (match.length > 2 && match.startsWith('/') && match.endsWith('/')) {
    try {
      return new RegExp(match.slice(1, -1));
    } catch (err) {
      throw new Error(`Invalid route regex ${match} in config: ${String(err)}`);
    }
  }
  return match;
}

/**
 * Build a real `ModelRouter` from layered config (production path). Registers
 * an adapter for each provider present in `config.providers` or in the
 * environment (ANTHROPIC_API_KEY / OPENAI_API_KEY / Ollama local default).
 *
 * Routing is local-first: config `routes` first, then Claude models to
 * Anthropic and OpenAI models to OpenAI (only when their key is set), and
 * every other model to local Ollama. Tagged ids (`name:tag`) and `gpt-oss`
 * are Ollama models and never leave the machine.
 */
/** A subscription plan (IN-015): a built-in (no endpoint, gate closed) or one from config `subscriptions`. */
export interface PlanEntry {
  readonly adapter: SubscriptionAdapter;
  readonly endpoint?: {
    readonly api: 'openai' | 'anthropic' | 'openai-responses' | 'copilot-sdk';
    readonly baseUrl: string;
    readonly quota: QuotaLimit;
  };
}

/**
 * Built-in plans UAS can call. ponytail: the provider's own limit (HTTP 429) is the real stop;
 * the window only says when UAS tries again in this process.
 */
const BUILTIN_PLAN_ENDPOINTS: Readonly<Record<string, NonNullable<PlanEntry['endpoint']>>> = {
  copilot: { api: 'copilot-sdk', baseUrl: 'https://api.githubcopilot.com', quota: { windowMs: 3600000 } },
  chatgpt: { api: 'openai-responses', baseUrl: OPENAI_URL, quota: { windowMs: 5 * 3_600_000 } },
};

/** Built-in plans + the user's configured ones. A configured id may not reuse a plan or provider id. */
export function subscriptionPlans(
  config: UasConfig,
  env: Readonly<Record<string, string | undefined>> = process.env
): PlanEntry[] {
  const builtinList = builtinSubscriptions(env);
  const reserved = new Set([
    ...BUILTIN_PROVIDERS,
    ...Object.keys(config.providers).filter((id) => providerEndpoint(config, id) !== undefined),
    ...builtinList.map((a) => a.id),
  ]);
  const configured = Object.entries(config.subscriptions).map(([id, c]): PlanEntry => {
    const taken = reserved.has(id);
    const clientId = isReservedClientId(id); // kept loadable: an old config must still start, but the plan is unusable
    return {
      adapter: {
        id,
        name: c.name ?? id,
        method: c.method,
        terms: taken || clientId ? 'forbidden' : c.terms,
        termsNote: taken
          ? `"${id}" is already a provider or plan id; use another id`
          : clientId
            ? 'Plan ids ending in -client are reserved for sign-in records. Rename this plan.'
            : 'The provider\'s terms are not confirmed for this app. Set "terms": "allowed" in ~/.uas/config.json only after you confirm them.',
        oauth: {
          clientId: c.clientId,
          tokenUrl: c.tokenUrl,
          ...(c.authorizeUrl !== undefined ? { authorizeUrl: c.authorizeUrl } : {}),
          ...(c.deviceUrl !== undefined ? { deviceUrl: c.deviceUrl } : {}),
          ...(c.revokeUrl !== undefined ? { revokeUrl: c.revokeUrl } : {}),
          scopes: c.scopes,
        },
      },
      endpoint: {
        api: c.api,
        baseUrl: c.baseUrl,
        quota: {
          ...(c.quota.requests !== undefined ? { requests: c.quota.requests } : {}),
          ...(c.quota.tokens !== undefined ? { tokens: c.quota.tokens } : {}),
          windowMs: c.quota.windowHours * 3_600_000,
        },
      },
    };
  });
  const builtins = builtinList.map((adapter): PlanEntry => {
    const endpoint = BUILTIN_PLAN_ENDPOINTS[adapter.id];
    return endpoint !== undefined ? { adapter, endpoint } : { adapter };
  });
  return [...builtins, ...configured];
}

/** Test seams for subscription plans (IN-015). */
export interface PlanOptions {
  readonly copilot?: CopilotRuntime;
  readonly cloudRun?: CommandRunner;
  /** Where sign-in tokens live. Default: the OS keychain. */
  readonly tokenStore?: TokenStore;
  /** Fetch for token refresh (OAuth endpoints). Default: global fetch. */
  readonly oauthFetch?: FetchFn;
}

// Workspace routers under the same server share a child and the tool safety lock.
const serverCopilot = new WeakMap<AuditLog, CopilotRuntime>();
const routerCopilot = new WeakMap<ModelRouter, CopilotRuntime>();
const copilotOwners = new WeakMap<CopilotRuntime, number>();
function copilotFor(config: UasConfig, audit?: AuditLog) {
  const shared = audit && serverCopilot.get(audit);
  if (shared) return shared;
  const runtime = new CopilotRuntime(
    resolveHomeDir(config),
    audit ?? { record: (e) => new AuditLog({ dir: defaultAuditDir(process.cwd()) }).record(e) }
  );
  if (audit) serverCopilot.set(audit, runtime);
  return runtime;
}

export function buildProviderRouter(config: UasConfig, audit?: AuditLog, planOptions: PlanOptions = {}): ModelRouter {
  const on = (id: string): boolean => isProviderOn(config, id);
  // Plans also need an explicit switch and a usable official sign-in.
  const allPlans = subscriptionPlans(config);
  const plans = allPlans.filter(
    (p) => p.endpoint !== undefined && disabledReason(p.adapter) === undefined && on(p.adapter.id)
  );
  // Key presets (OpenRouter, Hugging Face, xAI, ...) that are on. A config `baseUrl` replaces the default.
  const presets = KEY_PRESETS.filter((p) => on(p.id));
  // One source of truth: `providerEndpoint` (config `baseUrl`, else `DEFAULT_ENDPOINTS`, which holds every preset).
  const presetUrl = (p: KeyPreset): string => {
    const url = providerEndpoint(config, p.id);
    if (url === undefined) throw new Error(`No endpoint for key preset "${p.id}"`);
    return url;
  };
  // `<id>/<model>` goes to that provider (only the ones that are on).
  const clouds = cloudIds.filter(on).flatMap((id) => {
    try {
      const fields = configuredCloud(id, config.providers[id]);
      // A Vertex express key can be in the OS keychain, which is read only at call time.
      if (cloudProblem(id, fields, id === 'vertex')) return [];
      return [{ id, fields }];
    } catch {
      return [];
    }
  });

  const prefixed = [...plans.map((p) => p.adapter.id), ...presets.map((p) => p.id), ...clouds.map((c) => c.id)];

  const router = new ModelRouter({
    strict: true,
    rules: [
      ...config.routes.map((route) => ({
        match: toMatcher(route.match),
        provider: route.provider,
        ...(route.fallback !== undefined ? { fallback: route.fallback } : {}),
      })),
      ...prefixed.map((id) => ({ match: `${id}/`, provider: id })),
      { match: /^claude-[^:]*$/, provider: 'anthropic' },
      { match: /^(gpt-(?!oss)|o\d|chatgpt-)[^:]*$/, provider: 'openai' },
      { match: /^gemini-[^:]*$/, provider: 'gemini' },
      ...(on('ollama') ? [{ match: /^/, provider: 'ollama' }] : []),
    ],
    prices: config.prices,
    ...(config.defaultModel !== undefined ? { defaultModel: config.defaultModel } : {}),
  });
  const providers = config.providers as Record<string, Record<string, unknown>>;
  const anthropicKey = on('anthropic') ? providerKey(config, 'anthropic') : undefined;
  const anthropicUrl = providerEndpoint(config, 'anthropic') ?? ANTHROPIC_URL;
  const openaiKey = on('openai') ? providerKey(config, 'openai') : undefined;
  const openaiUrl = providerEndpoint(config, 'openai') ?? OPENAI_URL;
  const ollamaOn = on('ollama');
  const ollamaUrl = providerEndpoint(config, 'ollama') ?? OLLAMA_URL;
  const geminiKey = on('gemini') ? providerKey(config, 'gemini') : undefined;
  const geminiUrl = providerEndpoint(config, 'gemini') ?? GEMINI_URL;
  // Only enabled custom endpoints; an enabled-only entry can be a plan switch.
  const customEndpoints = Object.entries(providers).filter(
    ([id]) => !BUILTIN_PROVIDERS.has(id) && on(id) && providerEndpoint(config, id) !== undefined
  );

  const cloudFetch: FetchFn = (url, init) => globalThis.fetch(url, { ...init, redirect: 'error' });
  const cloudDlp = new DlpFilter({
    policy: { actions: { secret: 'block', ssn: 'block', ...config.dlp } },
    ...(audit !== undefined ? { audit } : {}),
  });
  // Model calls may go only to the endpoints of the providers set up here (the
  // user's own config + keys), and leave the machine only after DLP.
  // Runtime DLP default: block secrets + SSNs. Redacting PII silently changes
  // code the model edits ("doctor" is a health word, any 10-digit number a
  // phone), so those stay off unless "dlp" in ~/.uas/config.json turns them on.
  const residency = new ResidencyGuard({
    allowedEndpoints: [
      ...(anthropicKey !== undefined ? [anthropicUrl] : []),
      ...(openaiKey !== undefined ? [openaiUrl] : []),
      ...(geminiKey !== undefined ? [geminiUrl] : []),
      ...presets.map(presetUrl),
      ...customEndpoints.map(([id]) => providerEndpoint(config, id)).filter((u): u is string => typeof u === 'string'),
      ...plans.map((p) => p.endpoint?.baseUrl ?? ''),
      ...(ollamaOn ? [ollamaUrl] : []),
    ],
    ...(audit !== undefined ? { audit } : {}),
  });
  const fetch = guardedFetch(residency, cloudDlp);

  if (anthropicKey !== undefined) {
    router.register(new AnthropicAdapter({ apiKey: anthropicKey, baseUrl: anthropicUrl, fetch }));
  }
  if (openaiKey !== undefined) {
    router.register(new OpenAIAdapter({ apiKey: openaiKey, baseUrl: openaiUrl, fetch }));
  }
  if (geminiKey !== undefined) {
    router.register(new GeminiAdapter({ apiKey: geminiKey, baseUrl: geminiUrl, fetch }));
  }
  for (const [id, cfg] of customEndpoints) {
    const baseUrl = providerEndpoint(config, id);
    if (baseUrl === undefined) continue;
    const apiKey = providerKey(config, id);
    const modelMap = cfg['modelMap'] as Partial<Record<UasId, UasId>> | undefined;
    const models = cfg['models'] as readonly UasId[] | undefined;
    router.register(
      new CustomEndpointAdapter({
        providerId: id,
        ...(typeof cfg['name'] === 'string' ? { name: cfg['name'] } : {}),
        baseUrl,
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(modelMap !== undefined ? { modelMap } : {}),
        ...(models !== undefined ? { models } : {}),
        fetch,
      })
    );
  }
  // Plans: flat cost + quota. Models are `<plan>/<model>`; a user route can also send a bare
  // model to a plan. Token refresh goes to the provider's token URL, not through DLP (the
  // refresh token is a secret by design).
  const tokenStore = planOptions.tokenStore ?? new KeychainTokenStore();
  for (const { id, fields } of clouds) {
    const models = fields.models!;
    const cli = new CloudCredential(id, fields, planOptions.cloudRun);
    const resolve = async () => {
      const key =
        id === 'vertex-claude'
          ? undefined
          : (providerKey(config, id) ?? (await tokenStore.get(id).catch(() => undefined))?.accessToken);
      if (cloudProblem(id, fields, !!key))
        throw { code: 'auth', message: 'Set a Vertex project or express key', retryable: false };
      const auth = key
        ? new ApiKeyAuth(key, id === 'azure' ? 'api-key' : id === 'bedrock' ? 'x-api-key' : 'x-goog-api-key')
        : cli;
      const endpoint =
        id === 'bedrock'
          ? bedrockBase(fields)
          : id === 'azure'
            ? fields.endpoint!
            : vertexHost(key ? 'global' : fields.location);
      // Pin each cloud credential to its own origin, including when several clouds are active.
      const guard = (send: FetchFn) =>
        guardedFetch(new ResidencyGuard({ allowedEndpoints: [endpoint], ...(audit ? { audit } : {}) }), cloudDlp, send);
      const inner =
        id === 'bedrock'
          ? bedrockAdapter(fields, auth, guard, cloudFetch)
          : id === 'azure'
            ? azureAdapter(fields, auth, guard(cloudFetch))
            : vertexAdapter(id, fields, auth, guard(cloudFetch), !!key);
      return new CloudProvider(id, models, inner, key ? undefined : cli);
    };
    router.register({
      id,
      name: CLOUDS[id][0],
      listModels: async () => cloudModels(id, models),
      chat: async (req) => (await resolve()).chat(req),
      async *chatStream(req) {
        yield* (await resolve()).chatStream(req);
      },
    });
  }

  const oauthDeps = planOptions.oauthFetch !== undefined ? { fetch: planOptions.oauthFetch } : {};

  for (const { adapter, endpoint } of plans) {
    if (endpoint === undefined) continue;
    if (endpoint.api === 'copilot-sdk') {
      const runtime = planOptions.copilot ?? copilotFor(config, audit);
      routerCopilot.set(router, runtime);
      const gate = guardedFetch(residency, cloudDlp, async (_, init) => new Response(init?.body));
      router.register(
        new SubscriptionProvider(
          new CopilotAdapter({ runtime, gate }),
          { adapter, ensureFresh: () => runtime.requireSignedIn() },
          new PlanQuota(endpoint.quota)
        )
      );
      continue;
    }
    const auth = new SubscriptionAuth(adapter, tokenStore, oauthDeps);
    const inner =
      endpoint.api === 'anthropic'
        ? new AnthropicAdapter({ auth, baseUrl: endpoint.baseUrl, fetch })
        : endpoint.api === 'openai-responses'
          ? new OpenAIResponsesAdapter({ auth, baseUrl: endpoint.baseUrl, fetch })
          : new OpenAIAdapter({ auth, baseUrl: endpoint.baseUrl, fetch });
    // A plan that cannot list its models shows none, never OpenAI's or Anthropic's built-in names.
    if (inner instanceof OpenAIAdapter || inner instanceof AnthropicAdapter) inner.setModelCache([]);
    router.register(new SubscriptionProvider(inner, auth, new PlanQuota(endpoint.quota)));
  }
  // Key presets: the key is looked up on each call. Shell/.env first, then the keychain (D2): the key
  // from OpenRouter sign-in, or the Hugging Face sign-in token (refreshed first).
  const signIns = new Map(
    allPlans
      .filter((p) => p.adapter.grant === 'token' || p.adapter.grant === 'key')
      .map((p) => [p.adapter.id, p.adapter])
  );
  for (const preset of presets) {
    const signInWay = signIns.get(preset.id);
    const tokenAuth = signInWay?.grant === 'token' ? new SubscriptionAuth(signInWay, tokenStore, oauthDeps) : undefined;
    const fromKeychain = async (): Promise<string | undefined> =>
      tokenAuth !== undefined
        ? tokenAuth.freshToken()
        : signInWay?.grant === 'key'
          ? (await tokenStore.get(preset.id).catch(() => undefined))?.accessToken
          : undefined;
    router.register(
      new KeyProviderAdapter({
        preset,
        key: async () => providerKey(config, preset.id) ?? (await fromKeychain()),
        baseUrl: presetUrl(preset),
        fetch,
        userAgent: `UAS/${UAS_VERSION}`,
      })
    );
  }
  // Ollama is local and needs no key, but still requires an explicit switch.
  if (ollamaOn) router.register(new OllamaAdapter({ baseUrl: ollamaUrl, fetch }));

  return router;
}

/**
 * Compose the core runtime. The inference engine is required; everything else
 * is built from config + cwd when not supplied.
 */
/** Policy reloaders of the live runtimes in this process (see `reloadPolicy`). */
const liveReloaders = new Set<() => void>();

export function createRuntime(options: RuntimeOptions): UasRuntime {
  const cwd = resolve(options.cwd ?? process.cwd());
  const config = options.config ?? loadConfig({ cwd });
  let activeConfig = config;
  const storage =
    options.storage ??
    createStorage({
      backend: config.storage.backend,
      ...(config.storage.path !== undefined
        ? { sqlitePath: resolve(config.storage.path) }
        : { sqlitePath: join(resolveHomeDir(config), 'uas.sqlite') }),
    });

  const audit = options.audit ?? new AuditLog({ dir: defaultAuditDir(cwd) });
  const copilot =
    (options.provider instanceof ModelRouter ? routerCopilot.get(options.provider) : undefined) ??
    copilotFor(config, audit);
  copilotOwners.set(copilot, (copilotOwners.get(copilot) ?? 0) + 1);
  let closed = false;
  const classifier = new FileClassifier({
    root: cwd,
    audit,
    confidentialToCloud: config.classification.confidentialToCloud,
  });
  const unregisterClassifier = registerClassifier(classifier);
  const killSwitch = options.killSwitch ?? new KillSwitch({ dir: resolveHomeDir(config), audit });
  const { alerts, stop: stopWatching } = securityWatchers(audit, config, cwd);
  const buildPolicy = (): PolicyEngine =>
    runtimePolicy(cwd, config, options.permissions ?? openLocalPolicy(), audit, (p) => classifier.levelOf(p));
  const policy = buildPolicy();
  const reloadOwnPolicy = (): void => policy.reload(buildPolicy().effective);
  liveReloaders.add(reloadOwnPolicy);
  // SE-011 strict mode: short command timeout, no environment passthrough.
  const strict = policy.effective.mode === 'strict';
  // IN-018: team cache outside the budget, so a hit costs nothing. Local runs share one tenant.
  const teamCache = config.cache.team ? new TeamCache({ ttlMs: config.cache.ttlSeconds * 1000, storage }) : undefined;
  const spendByActor: SpendByActor = new Map();
  const budgeted = withBudget(options.provider, policy, spendByActor);
  const provider = teamCache
    ? withTeamCache(budgeted, teamCache, () => {
        const c = runContext.getStore();
        return { tenant: c?.tenant ?? 'local', role: c?.role ?? (c?.tenant === undefined ? 'admin' : 'viewer') };
      })
    : budgeted;
  // IN-013: offered only when Playwright is installed; network rules decide where it may go.
  const browsing = playwrightInstalled();
  const enabledOrigins = () => {
    const urls = [
      ...Object.keys(activeConfig.providers)
        .filter((id) => isProviderOn(activeConfig, id))
        .map((id) => providerEndpoint(activeConfig, id)),
      ...Object.values(activeConfig.mcp.servers).flatMap((s) => (s.enabled && 'url' in s ? [s.url] : [])),
    ];
    return new Set(urls.map((url) => safeOrigin(url ?? '')).filter((o): o is string => !!o));
  };
  // In a chat the approval mode decides if a command may run, so it needs a shell to run in.
  // Full auto asks nobody: there the command stays inside the system's sandbox. Runs without a mode keep
  // the old rule: no sandbox given, no commands.
  const systemSandbox = new SeatbeltSandbox([], homeTools());
  const isolates = (): boolean =>
    options.sandboxBackend !== undefined
      ? options.sandboxBackend.isAvailable() && options.sandboxBackend.isolates !== false
      : systemSandbox.isAvailable();
  const backendFor = (mode: ApprovalMode | undefined, gitDir?: string): { backend?: SandboxBackend } => {
    if (options.sandboxBackend !== undefined) return { backend: options.sandboxBackend };
    if (mode === undefined) return {};
    if (mode !== 'full-auto' || !systemSandbox.isAvailable()) return { backend: new HostShell() };
    return { backend: gitDir === undefined ? systemSandbox : new SeatbeltSandbox([], homeTools(), gitDir) };
  };
  const makeExecutor = (
    root: string,
    extra: readonly Tool[] = [],
    mode?: ApprovalMode,
    grants?: Set<string>,
    gitDir?: string
  ): ToolExecutor =>
    new ToolExecutor({
      root,
      ...(extra.length > 0 || browsing
        ? { tools: [...BUILTIN_TOOLS, ...(browsing ? [browserTool] : []), ...extra] }
        : {}),
      sandbox: new Sandbox({
        root,
        ...backendFor(mode, gitDir),
        ...(strict ? { maxTimeoutMs: STRICT_TIMEOUT_MS, noEnv: true } : {}),
      }),
      permissions: policy,
      ...(mode ? { chat: { mode, policy, origins: enabledOrigins(), audit, grants } } : {}),
      ...(options.approver !== undefined ? { approver: options.approver } : {}),
    });
  const executor = options.executor ?? makeExecutor(cwd);
  // MCP servers of the user's own config: started on the first run that needs them, stopped by close().
  const mcpRunning = new Map<string, { readonly settings: string; readonly started: Promise<McpConnection[]> }>();
  const mcpTools = async (): Promise<Tool[]> => {
    const servers = Object.entries(activeConfig.mcp.servers).filter(([, s]) => s.enabled);
    const started = servers.map(([name, server]) => {
      let running = mcpRunning.get(name);
      if (running === undefined) {
        const list = startMcpServers([[name, server]], cwd, activeConfig, audit, options.readSecret);
        running = { settings: JSON.stringify(server), started: list };
        mcpRunning.set(name, running);
      }
      return running.started;
    });
    return (await Promise.all(started)).flat().flatMap((c) => c.tools);
  };
  /** Stop servers that were removed, turned off or changed, and forget failed ones so they get another try. */
  const refreshMcp = async (): Promise<void> => {
    for (const [name, running] of [...mcpRunning]) {
      const now = activeConfig.mcp.servers[name];
      const connections = await running.started;
      if (now?.enabled === true && JSON.stringify(now) === running.settings && connections.length > 0) continue;
      mcpRunning.delete(name);
      closeMcp(connections);
    }
  };
  const repo = new GitOps(cwd, audit);
  const worktrees = new WorktreeManager(repo, audit);
  const artifacts = new ArtifactStore(cwd, audit);
  const reviewGate = new ReviewGate({ config: config.review, provider, audit });

  const sessions = new SessionStore(storage);
  const tasks = new TaskStore(storage);
  const lifecycle = new TaskLifecycle(tasks);
  const memoryRoot = options.memoryRoot ?? join(resolveHomeDir(config), 'memory');
  const memory = new MemoryVault({ rootDir: memoryRoot, storage });
  const agents = new AgentStore(storage);

  // IN-010: the Local Model Hub. It manages local models over the Ollama engine
  // (the local-first default) and the shared storage. The engine is best-effort:
  // if Ollama is not reachable the hub still works (its store + hardware are
  // offline); engine calls surface the failure to the caller.
  const ollamaUrl = providerEndpoint(config, 'ollama') ?? OLLAMA_URL;
  const modelHub = new ModelHub({
    storage,
    engine: new OllamaEngine({ baseUrl: ollamaUrl }),
  });

  // IN-019: on a low-end machine keep local models within the memory budget:
  // swap a too-big model for the largest one that fits, or refuse before an OOM.
  const lowEnd = lowEndProfile(modelHub.hardware(), config.lowEnd);
  const fitModel = async (model: string): Promise<string> => {
    const local = [...modelHub.listInstalled(), ...(await modelHub.engineModels().catch(() => []))];
    const id = model === DEFAULT_MODEL ? activeConfig.defaultModel : model;
    if (id === undefined) return pickModel(local, lowEnd)?.id ?? model; // no default set: best local fit
    const size = local.find((m) => m.id === id)?.sizeBytes;
    if (size === undefined || size <= lowEnd.maxModelBytes) return model; // cloud, unknown size, or fits
    const smaller = pickModel(local, lowEnd);
    const need = `${id} needs about ${formatBytes(size * DEFAULT_FIT_OVERHEAD)}; low-end mode allows ${formatBytes(lowEnd.maxModelBytes * DEFAULT_FIT_OVERHEAD)}`;
    if (smaller === undefined) {
      throw new Error(`${need}. Install a smaller 4-bit model, or set "lowEnd": "off" in ~/.uas/config.json.`);
    }
    process.stderr.write(`low-end mode: ${need}, using ${smaller.id}\n`);
    return smaller.id;
  };

  // IN-011: the knowledge base. Local-first — the default embedder is offline and
  // search is in-memory over the shared storage. No source is registered by
  // default; callers (CLI/API) add a source (e.g. a FileSource over the project)
  // and ingest before searching.
  const knowledge = new KnowledgeBase({ storage });

  // IN-012: the prompt manager. Local-first — a versioned registry over the
  // shared storage, with rendering, a test harness, and injection detection.
  // The injection gate is on by default (untrusted variable values are scanned
  // before a prompt is built).
  const prompts = new PromptManager({ storage });

  // IP-010: the capability compatibility engine. Pure + offline — it checks the
  // built-in editor/adapter profiles and a representative model set against the
  // runtime's offered capabilities and protocol versions, and surfaces gaps.
  const compat = createCompatibilityEngine({ version: UAS_VERSION });

  // IF-003: lifecycle hooks, fired around every run and tool call.
  const hooks = new HooksEngine();
  let currentSession: string | undefined;

  const expandHome = (dir: string): string => (dir.startsWith('~') ? join(homedir(), dir.slice(1)) : resolve(cwd, dir));

  // One registry for imported content: ECC (SE-001–SE-007) and plugin content (IP-011).
  let contentRegistry = new CapabilityRegistry();
  const contentOptions = { licenseApproved: config.ecc.licenseApproved, reviewed: config.ecc.reviewed };
  // EC-008/EC-012: sources from `uas capability install`, and the signature check for all sources.
  const capabilities = new CapabilityStore({
    ...contentOptions,
    homeDir: resolveHomeDir(config),
    uasVersion: UAS_VERSION,
    trustedKeys: config.capabilities.trustedKeys,
    audit,
  });
  const router = options.provider instanceof ModelRouter ? options.provider : undefined;
  const newPluginHost = (): PluginHost =>
    new PluginHost({
      dirs: [join(resolveHomeDir(config), 'plugins'), ...activeConfig.plugins.dirs.map(expandHome)],
      enabled: activeConfig.plugins.enabled,
      uasVersion: UAS_VERSION,
      hooks,
      registry: contentRegistry,
      cwd,
      quarantineReason: (dir) => capabilities.quarantineReason(dir),
      ...(router !== undefined
        ? { registerProvider: (adapter: ProviderAdapter) => void router.register(adapter) }
        : {}),
      log: (line) => process.stderr.write(`${line}\n`),
    });
  let plugins = newPluginHost();
  const usesContent = (): boolean =>
    config.ecc.root !== undefined || activeConfig.plugins.enabled.length > 0 || capabilities.hasSources;
  /** Hooks of the sources, to take them off before the sources load again. */
  let sourceHooks: string[] = [];

  // Loaded once on first use (the ECC import reads ~500 files).
  let inheritedLoad: Promise<InheritedContent | undefined> | undefined;
  const loadInherited = (): Promise<InheritedContent | undefined> => {
    inheritedLoad ??= (async () => {
      if (!usesContent()) return undefined;
      await plugins.load();
      const licensed = capabilities.licensed();
      const content = new InheritedContent(contentRegistry, {
        ...contentOptions,
        licenseOk: (source) => licensed.has(source),
      });
      let eccRoot = config.ecc.root !== undefined ? expandHome(config.ecc.root) : undefined;
      if (eccRoot !== undefined) {
        if (!existsSync(eccRoot)) throw new Error(`ECC root not found: ${eccRoot} (config "ecc.root")`);
        const quarantine = capabilities.quarantineReason(eccRoot);
        await importCapabilities(createEccAdapter(), contentRegistry, eccRoot, {
          ...(quarantine !== undefined ? { quarantine } : {}),
        });
      }
      // `ecc.root` wins over an installed `ecc`: two versions must not mix.
      await capabilities.load(contentRegistry, eccRoot !== undefined ? ['ecc'] : []);
      eccRoot ??= capabilities.dir('ecc');
      if (config.ecc.hooks && eccRoot !== undefined) {
        const eccHooks = content.list('hook').filter((c) => c.source === 'ecc'); // plugin hooks bind on plugin load
        const bound = bindEccHooks(hooks, eccHooks, {
          pluginRoot: eccRoot,
          cwd,
          sessionId: () => currentSession,
          hookProfile: config.ecc.hookProfile ?? eccManifest(eccRoot)?.hookProfile ?? 'standard',
        });
        sourceHooks.push(...bound);
      }
      // Sources from the Store whose hooks the user turned on.
      for (const [id, source] of capabilities.list()) {
        const dir = capabilities.dir(id);
        if (source.hooks !== true || source.off === true || dir === undefined) continue;
        if (id === 'ecc' && config.ecc.hooks) continue; // bound above
        const tree = join(dir, STORE_TREE);
        const own = content.list('hook').filter((c) => c.source === id);
        const pluginRoot = existsSync(tree) ? tree : dir;
        sourceHooks.push(...bindEccHooks(hooks, own, { pluginRoot, cwd, sessionId: () => currentSession }));
      }
      return content;
    })();
    return inheritedLoad;
  };
  const needInherited = async (): Promise<InheritedContent> => {
    const content = await loadInherited();
    if (content === undefined) {
      throw new Error(
        'No ECC content: set "ecc": { "root": "<path to an ECC checkout>" } in ~/.uas/config.json, ' +
          'or run: uas capability install ecc <folder>'
      );
    }
    return content;
  };

  // The skills used last come first in the list that the model sees.
  const RECENT_SKILLS = 'chat/recent-skills';
  const recentSkills = (): readonly string[] => storage.get<string[]>(RECENT_SKILLS) ?? [];
  const noteSkill = (id: string): void => {
    storage.set(RECENT_SKILLS, [id, ...recentSkills().filter((s) => s !== id)].slice(0, 50));
    if (activeConfig.chat.autoAdd) markUsed(storage, id);
  };

  /** One agent run (the kill switch wrapper is in `runtime.runTask`). */
  async function runOnce(runOptions: RunTaskOptions, signal: AbortSignal, helperRoot?: string): Promise<AgentResult> {
    // A delegated agent reads the parent's copy without owning its worktree or running hooks.
    const helper = helperRoot !== undefined;
    const { live } = runOptions;
    const dry = runOptions.dryRun === true;
    const savedMode =
      runOptions.sessionId === undefined
        ? undefined
        : sessions.getSession(runOptions.sessionId)?.metadata?.approvalMode;
    const selected =
      runOptions.approvalMode ?? savedMode ?? (runOptions.chat ? activeConfig.approvals.defaultMode : undefined);
    let approvalMode: ApprovalMode | undefined;
    if (selected !== undefined) {
      approvalMode = APPROVAL_MODES.find((m) => m === selected);
      if (!approvalMode || !policy.effective.allowedModes.includes(approvalMode))
        throw new Error('Approval mode blocked. Choose another mode.');
      if (runOptions.executor || options.executor) throw new Error('Custom executor blocked. Use standard tools.');
      if (approvalMode === 'full-auto' && (dry || !runOptions.worktree) && !isolates())
        throw new Error('Full auto needs a sandbox or worktree. Use worktree.');
    }
    const runHooks = dry || helper ? new HooksEngine() : hooks;
    // Only touch the (async) import when ECC is configured: no extra await on the plain path.
    const inherited = usesContent() ? await loadInherited() : undefined;
    const saved = !helper && runOptions.agent !== undefined ? agents.get(runOptions.agent) : undefined;
    const imported =
      runOptions.agent !== undefined && saved === undefined && inherited?.has('agent', runOptions.agent) === true
        ? inherited.agent(runOptions.agent)
        : undefined;
    if (runOptions.agent !== undefined && saved === undefined && imported === undefined) {
      throw new Error(`Unknown agent "${runOptions.agent}"`);
    }
    // EC-013: say which needed skills this run does not have.
    const warnNotLoaded = (lines: readonly string[]): void => {
      for (const line of lines) process.stderr.write(`needed skill not loaded: ${line}\n`);
    };
    warnNotLoaded(imported?.notLoaded ?? []);
    const requested = runOptions.model ?? saved?.model ?? DEFAULT_MODEL;
    const model = lowEnd.lowEnd ? await fitModel(requested) : requested; // no extra await off low-end
    // EV-003: `defaultEffort` fills in only for a model that has that level.
    const fallbackEffort = activeConfig.defaultEffort;
    const effort =
      runOptions.effort ??
      (fallbackEffort !== undefined &&
      hasEffort(model === DEFAULT_MODEL ? (activeConfig.defaultModel ?? '') : model, fallbackEffort)
        ? fallbackEffort
        : undefined);
    const maxIterations = runOptions.maxIterations ?? saved?.maxIterations;
    const profile = runOptions.profile ?? saved?.profile ?? options.context?.profile ?? 'dev';

    // System prompt: the agent's own, else the configured one, else the
    // profile's (an imported ECC context replaces the built-in, SE-007); then
    // imported rule packs (SE-004) and skills (SE-003).
    const extras: string[] = [];
    if ((runOptions.rules?.length ?? 0) > 0 || (runOptions.skills?.length ?? 0) > 0) {
      const content = await needInherited();
      if (runOptions.rules !== undefined && runOptions.rules.length > 0) extras.push(content.rules(runOptions.rules));
      if (runOptions.skills !== undefined && runOptions.skills.length > 0) {
        const { text, notLoaded } = content.skills(runOptions.skills);
        if (activeConfig.chat.autoAdd && !dry)
          for (const ref of runOptions.skills) markUsed(storage, content.find('skill', ref).id);
        extras.push(text);
        warnNotLoaded(notLoaded);
      }
    }
    const basePrompt =
      saved?.systemPrompt ??
      imported?.systemPrompt ??
      options.context?.systemPrompt ??
      inherited?.context(profile) ??
      CONTEXT_PROFILES[profile].systemPrompt;
    const keptId = typeof runOptions.worktree === 'object' ? runOptions.worktree.id : undefined;
    const kept = keptId === undefined || dry ? undefined : await worktrees.get(keptId);
    if (keptId !== undefined && !dry && kept === undefined) throw new Error(`No worktree "${keptId}"`);
    // The project can be a folder inside the git repo: work in the same folder of the copy.
    const inCopy = async (copy: AgentWorktree): Promise<string> =>
      join(copy.path, relative(realpathSync.native(await repo.root()), realpathSync.native(cwd)));
    if (live !== undefined) {
      extras.unshift(chatGuide(kept === undefined ? cwd : await inCopy(kept), approvalMode));
      for (const text of [
        projectNotes(cwd),
        lessonsFor(memory, cwd),
        skillIndex(inherited, recentSkills(), runOptions.task),
      ])
        if (text !== '') extras.push(text);
      // Settings › "Use my skills and agents by itself": the skill that clearly fits is read before the model starts.
      const best =
        activeConfig.chat.autoUse && !runOptions.skills?.length ? bestSkill(inherited, runOptions.task) : undefined;
      const body = best !== undefined ? inherited!.skill(best.id) : '';
      if (best !== undefined && body.length <= SKILL_INLINE_MAX) {
        extras.push(
          `# Skill for this task: ${best.source}:${best.name}\n\nUAS loaded it because it fits. Follow it.\n\n${body}`
        );
        noteSkill(best.id);
        live.onSkill?.(best.id);
      }
      if (activeConfig.chat.autoUse) {
        const agentsText = agentIndex(inherited, runOptions.task);
        if (agentsText !== '') extras.push(agentsText);
      }
    }
    // Absolute mode comes last, so no agent prompt or rule pack before it can soften it.
    if (activeConfig.chat.absolute) extras.push(ABSOLUTE_MODE);
    const contextCap = lowEndContextCap(lowEnd, router, activeConfig, model);
    const maxTokens =
      live?.contextTokens ??
      options.context?.maxTokens ??
      (contextCap !== undefined ? Math.min(CONTEXT_PROFILES[profile].maxTokens, contextCap) : undefined);
    const context = new ContextManager({
      ...options.context,
      profile,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      // A chat compacts between turns, with a real summary. This is only the safety net inside one long turn.
      ...(live !== undefined ? { compactionThreshold: 0.95 } : {}),
      systemPrompt: [basePrompt, ...extras].join('\n\n'),
      beforeCompact: (messages) => void runHooks.emit('PreCompact', { messages: messages.length }),
    });
    // Continuing a session: seed the model context with its prior turns so
    // the conversation carries over (CLI chat, API, editor sessions).
    let resumed = false;
    if (runOptions.sessionId !== undefined) {
      const prior = sessions.getSession(runOptions.sessionId);
      if (prior !== undefined && prior.messages.length > 0) {
        context.setMessages(live !== undefined ? contextMessages(prior) : answerCalls(prior.messages));
        resumed = true;
      }
    }
    if (!helper) currentSession = runOptions.sessionId;
    if (!resumed && runHooks.countFor('SessionStart') > 0) {
      await runHooks.emit('SessionStart', { sessionId: runOptions.sessionId });
    }
    const submit =
      runHooks.countFor('UserPromptSubmit') > 0
        ? await runHooks.emit('UserPromptSubmit', { prompt: runOptions.task })
        : undefined;
    if (submit?.aborted === true) {
      const reason = submit.blocked ?? submit.results.find((r) => !r.ok)?.error ?? 'hook failed';
      throw new Error(`Blocked by a UserPromptSubmit hook: ${reason}`);
    }
    // An imported agent gets only the tools it names (SE-001); hooks see every call (SE-005).
    // RT-008: an isolated worktree when asked (and the project is a git repo).
    const wt =
      kept ??
      (runOptions.worktree === true && !dry && runOptions.folder === undefined && (await repo.isRepo())
        ? await worktrees.create(`${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`)
        : undefined);
    const root = helperRoot ?? runOptions.folder ?? (wt === undefined ? cwd : await inCopy(wt));
    if (approvalMode === 'full-auto' && !wt && !isolates())
      throw new Error('Full auto needs a sandbox or worktree. Use worktree.');
    const extra: Tool[] =
      !helper && runOptions.executor === undefined && options.executor === undefined ? await mcpTools() : [];
    if (live !== undefined && inherited !== undefined && inherited.list('skill').length > 0)
      extra.push(skillTool(inherited, (source) => capabilities.dir(source), noteSkill));
    if (
      live !== undefined &&
      inherited !== undefined &&
      activeConfig.chat.autoUse &&
      inherited.list('agent').length > 0
    )
      extra.push(
        agentTool(
          inherited,
          async (agent, task) => {
            const r = await runOnce(
              { task, agent, approvalMode: 'plan', model: runOptions.model, onEvent: runOptions.onEvent },
              signal,
              root
            );
            return r.ok ? r.finalText : say('msg.helperStopped', { reason: r.error ?? r.stopReason });
          },
          (id) => {
            if (activeConfig.chat.autoAdd) markUsed(storage, id);
          }
        )
      );
    if (live?.tools !== undefined) extra.push(...live.tools);
    const real =
      runOptions.executor ??
      (approvalMode || wt !== undefined || extra.length > 0 || runOptions.folder !== undefined
        ? makeExecutor(root, extra, approvalMode, live?.grants, wt && (await repo.commonDir()))
        : executor);
    // RT-013: the dry run and mocks sit right on the real tools, under the agent filter, hooks and trace.
    const sim = dry ? dryRun(real) : real;
    const base = runOptions.mocks !== undefined ? withMocks(sim, runOptions.mocks) : sim;
    const allowed = imported?.tools !== undefined ? new ToolSubsetExecutor(base, imported.tools) : base;
    const subset = helper ? new ToolSubsetExecutor(allowed, ['read', 'search', 'grep']) : allowed;
    // SG-021/SG-020: note the files this run writes (license scan + provenance after the run).
    const written = new Set<string>();
    let calls = 0;
    const scoped: Executor = {
      definitions: () => subset.definitions(),
      async execute(name, input, sig) {
        const path = input['path'];
        const writes = (name === 'write' || name === 'edit') && typeof path === 'string';
        const callId = `${name}-${(calls += 1)}`;
        live?.onTool({ id: callId, name, input });
        if (writes && wt === undefined) live?.beforeWrite(resolve(root, path));
        const r = await subset.execute(name, input, sig);
        live?.onTool({ id: callId, name, input, result: { ok: r.ok, output: r.ok ? r.output : failureOf(r) } });
        const ran = !dry && !(runOptions.mocks !== undefined && Object.hasOwn(runOptions.mocks, name));
        if (r.ok && ran && writes) {
          written.add(slashes(relative(root, resolve(root, path))));
        }
        return r;
      },
    };
    // IF-002: every run gets a trace (<cwd>/.uas/traces) and audited tool calls.
    const observer = new RunObserver({
      traceDir: join(cwd, '.uas', 'traces'),
      audit,
      ...(runOptions.runId !== undefined ? { runId: runOptions.runId } : {}),
    });
    // The session exists before the loop starts (the same one the loop would make), so
    // callers learn its id with the first iteration: the dashboard's task list (CC-022).
    const sessionId =
      runOptions.sessionId ?? sessions.createSession({ model, provenance: { agentId: 'agent-loop', model } }).id;
    if (approvalMode) {
      const session = sessions.getSession(sessionId) ?? sessions.createSession({ id: sessionId, model });
      sessions.saveSession({ ...session, metadata: { ...session.metadata, approvalMode } });
    }
    const loop = new AgentLoop({
      provider,
      executor: new TracingExecutor({
        executor: new HookedExecutor(scoped, runHooks),
        tracer: observer.tracer,
        risk: observer.risk,
        audit,
        ...(runOptions.actor !== undefined ? { actor: runOptions.actor } : {}),
      }),
      context,
      model,
      ...(effort !== undefined ? { effort } : {}),
      ...(live === undefined && activeConfig.maxAnswerTokens !== undefined
        ? { maxTokens: activeConfig.maxAnswerTokens }
        : {}),
      session: sessions,
      task: lifecycle,
      sessionId,
      ...(maxIterations !== undefined ? { maxIterations } : {}),
      // Nobody waits at the screen: a busy server gets some time before the work is given up.
      ...(live === undefined && !helper ? { retryWaitsMs: TASK_RETRY_WAITS_MS } : {}),
      signal,
      ...(live !== undefined
        ? { onText: live.onText, onThinking: live.onThinking, onPicture: live.onPicture, noTools: live.noTools }
        : {}),
      onIteration: (info: IterationInfo) => {
        observer.iteration({
          iteration: info.iteration,
          toolCalls: info.toolCalls,
          inputTokens: info.usage.inputTokens,
          outputTokens: info.usage.outputTokens,
          costUsd: info.costUsd,
          text: info.text,
        });
        runOptions.onEvent?.({
          type: 'iteration',
          iteration: info.iteration,
          toolCalls: info.toolCalls,
          text: info.text,
          usage: info.usage,
          costUsd: info.costUsd,
          pace: info.pace,
          sessionId,
        });
      },
    });
    // The note names the run in the dashboard's Monitor (CC-009); trace data is secret-scrubbed.
    observer.start(`${dry ? '[dry run] ' : ''}${runOptions.task}`.slice(0, 200), {
      model,
      agent: runOptions.agent ?? 'uas',
    });
    let result: AgentResult;
    try {
      const ctx = {
        costAtStart: options.provider instanceof ModelRouter ? options.provider.totalCostUsd() : 0,
        ...(activeConfig.spendingLimit.perTaskUsd !== undefined
          ? { perTaskUsd: activeConfig.spendingLimit.perTaskUsd }
          : {}),
        ...(runOptions.actor !== undefined ? { actor: runOptions.actor } : {}),
        ...(runOptions.tenant !== undefined ? { tenant: runOptions.tenant } : {}),
        ...(runOptions.role !== undefined ? { role: runOptions.role } : {}),
      };
      result = await runContext.run(ctx, () => loop.run(runOptions.task, runOptions.images));
    } catch (err) {
      observer.end(false, String(err));
      throw err;
    }
    observer.end(result.ok, result.error);
    const who = runOptions.actor !== undefined ? { actor: runOptions.actor } : {};
    const agentName = runOptions.agent ?? 'uas';
    const prov = provenanceFor(model, agentName, result.sessionId ?? '', runOptions.task);
    let merged = wt === undefined;
    if (wt) {
      const subject = `uas(${agentName}): ${runOptions.task.split('\n')[0]!.slice(0, 60)}`;
      const commit = await worktrees.commit(wt, subject, prov);
      if (kept !== undefined) {
        result = { ...result, worktree: { id: wt.id, branch: wt.branch, merged: false } };
      } else if (commit === undefined) {
        await worktrees.remove(wt.id);
        result = { ...result, worktree: { id: wt.id, branch: wt.branch, merged: false } };
      } else {
        artifacts.save(`patch-${agentName.replace(/[^A-Za-z0-9._-]/g, '-')}`, await repo.diff('HEAD', wt.branch), {
          kind: 'patch',
          ...(result.sessionId !== undefined ? { session: result.sessionId } : {}),
          ...who,
        });
        try {
          await worktrees.merge(wt.id, { gate: reviewGate, generator: model, ...who });
          merged = true;
          result = { ...result, worktree: { id: wt.id, branch: wt.branch, merged: true, commit } };
        } catch (err) {
          // Blocked by review or a conflict: the worktree + branch stay for a human.
          const blocked = err instanceof Error ? err.message : String(err);
          result = { ...result, worktree: { id: wt.id, branch: wt.branch, merged: false, commit, blocked } };
        }
      }
    }
    if (written.size > 0) {
      // SG-020: which model/agent/session/prompt wrote each file.
      recordProvenance(cwd, [...written], prov, audit, runOptions.actor);
      // SG-021: generated code is license-scanned; findings go to the audit log + .uas/license-scans.jsonl.
      scanLicenses(merged ? cwd : root, { files: [...written], audit, dependencies: false, ...who });
    }
    if (runHooks.countFor('Stop') > 0) await runHooks.emit('Stop', { sessionId: result.sessionId, ok: result.ok });
    runOptions.onEvent?.({ type: 'result', result });
    return result;
  }

  const runtime: UasRuntime = {
    copilot,
    get config() {
      return activeConfig;
    },
    cwd,
    storage,
    sessions,
    tasks,
    lifecycle,
    executor,
    memory,
    agents,
    policy,
    audit,
    killSwitch,
    classifier,
    alerts,
    git: repo,
    worktrees,
    artifacts,
    reviewGate,
    teamCache,
    modelHub,
    knowledge,
    prompts,
    compat,
    engine: provider,
    hooks,
    inherited: loadInherited,
    capabilities,
    get plugins() {
      return plugins;
    },
    lowEnd,
    async runTask(runOptions) {
      // SG-016: refuse while the kill switch is engaged; register so engage aborts this run.
      const run = killSwitch.track(runOptions.signal);
      try {
        return await runOnce(runOptions, run.signal);
      } finally {
        run.done();
      }
    },
    async runWorkflow(ref, args, workflow = {}) {
      const content = await needInherited();
      const source = (content.find('workflow', ref).payload as { source: string }).source;
      return runWorkflowScript(source, args, {
        concurrency: workflow.concurrency ?? lowEnd.concurrency,
        ...(workflow.log !== undefined ? { log: workflow.log } : {}),
        agent: async (prompt, agentOptions) => {
          const task =
            agentOptions.schema === undefined
              ? prompt
              : `${prompt}\n\nReply with only a JSON object that follows this JSON Schema:\n${JSON.stringify(agentOptions.schema)}`;
          const result = await runtime.runTask({
            task,
            ...(agentOptions.agentType !== undefined ? { agent: agentOptions.agentType } : {}),
            ...(workflow.model !== undefined ? { model: workflow.model } : {}),
          });
          if (!result.ok) return null;
          return agentOptions.schema === undefined ? result.finalText : (parseJsonReply(result.finalText) ?? null);
        },
      });
    },
    listProviders() {
      const p = options.provider;
      if ('providerIds' in p) return (p as ModelRouter).providerIds;
      const id = (p as { id?: UasId }).id;
      return id !== undefined ? [id] : [];
    },
    async listModels() {
      const p = options.provider;
      if ('listModels' in p) return (p as ProviderAdapter).listModels();
      return [];
    },
    listProblems: () => (options.provider instanceof ModelRouter ? options.provider.listProblems : {}),
    reloadProviders(nextConfig) {
      const p = options.provider;
      if (!(p instanceof ModelRouter)) throw new Error('This runtime cannot reload providers.');
      p.reloadFrom(buildProviderRouter(nextConfig, audit, { copilot }));
      activeConfig = nextConfig;
    },
    infer: (request) => provider.chat(request),
    runTool: (name, input, { mode, grants, signal }) =>
      makeExecutor(cwd, [], mode, grants).execute(name, input, signal),
    modeProblem(mode, worktree) {
      if (!policy.effective.allowedModes.includes(mode)) return 'policy';
      return mode === 'full-auto' && !worktree && !isolates() ? 'isolation' : undefined;
    },
    async reloadContent(nextConfig) {
      await inheritedLoad?.catch(() => undefined);
      activeConfig = { ...activeConfig, mcp: nextConfig.mcp, plugins: nextConfig.plugins };
      for (const plugin of plugins.list()) await plugins.unload(plugin.id).catch(() => false);
      for (const id of sourceHooks) hooks.unregister(id);
      sourceHooks = [];
      contentRegistry = new CapabilityRegistry();
      plugins = newPluginHost();
      inheritedLoad = undefined;
      await refreshMcp();
    },
    reloadPolicy() {
      for (const reload of liveReloaders) reload();
    },
    usage() {
      return {
        used: policy.resourceUsage,
        limits: policy.resourceLimits,
        byActor: [...spendByActor].map(([actor, r]) => ({ actor, ...r })),
      };
    },
    close() {
      if (closed) return;
      closed = true;
      const owners = (copilotOwners.get(copilot) ?? 1) - 1;
      copilotOwners.set(copilot, owners);
      if (!owners) void copilot.stop();
      void hooks.emit('SessionEnd', {});
      for (const { started } of mcpRunning.values()) void started.then(closeMcp);
      unregisterClassifier();
      liveReloaders.delete(reloadOwnPolicy);
      stopWatching();
      storage.close();
    },
  };
  return runtime;
}
