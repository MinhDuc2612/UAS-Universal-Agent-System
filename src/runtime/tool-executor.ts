/**
 * UAS — Tool executor (RT-002).
 *
 * Six built-in tools (read, write, edit, bash, search, grep). Every invocation
 * passes through the permissions engine (SG-001) and, for file operations, the
 * sandbox's file scoping (SG-002). `bash` runs inside the isolation boundary
 * (default-deny when no backend is configured).
 *
 * The executor is provider-agnostic: it exposes `definitions()` (tool schemas
 * for the model) and `execute(name, input)` (a `ToolResult` to feed back as a
 * `toolResult` content block).
 */
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import type { ToolDefinition, ToolParameterSchema } from '../intelligence/providers/interface.js';
import { matchGlob, type Operation, type PermissionChecker, type PermissionDecision } from '../security/permissions.js';
import type { Sandbox } from '../security/sandbox.js';
import type { AuditLog } from '../security/audit-log.js';
import type { PolicyEngine } from '../security/policy-engine.js';
import { nativePath } from '../security/programs.js';
import { encodingOf, textOf } from '../infrastructure/text-file.js';
import { decideMode, namesSecretFile, secretFile, type ApprovalMode } from '../security/approval-mode.js';

/** Result of a single tool invocation. */
export interface ToolResult {
  ok: boolean;
  /** Human/model-readable output (the tool result content). */
  output: string;
  /** Present when the tool was denied by policy or failed. */
  error?: string;
}

/** Why a tool failed. A command that ran and failed says it in `output` (exit code, stderr), not in `error`. */
export const failureOf = (r: ToolResult): string => [r.output, r.error].filter(Boolean).join('\n') || 'unknown';

/**
 * The structural contract the agent loop needs from a tool executor (RT-001).
 * `ToolExecutor` satisfies it directly; decorators (e.g. the IF-002
 * `TracingExecutor`) satisfy it without exposing their internals.
 */
export interface Executor {
  definitions(): ToolDefinition[];
  /** `signal`: the run's abort signal; a long tool stops when it fires (SG-016). */
  execute(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
}

/** The shared context a tool executes against. */
export interface ToolContext {
  /** The project root. All file paths are resolved relative to this. */
  root: string;
  /** File-scoping + command isolation (SG-002). */
  sandbox: Sandbox;
  /**
   * Per-file read check for tools that touch many files (grep, search). The
   * executor checks only the tool's own target, so without this a deny rule
   * on one file (e.g. `.env`) would not stop `grep` from reading it.
   */
  canRead?: (relPath: string) => boolean;
  /** Per-request network check for tools that fetch more than their own target (browser). */
  canReach?: (url: string) => boolean;
  /** The run's abort signal (kill switch, cancel): long tools stop when it fires. */
  signal?: AbortSignal;
}

/** A single tool: schema + implementation. */
export interface Tool {
  readonly remoteUrl?: string;
  readonly name: string;
  readonly description: string;
  readonly parameters: ToolParameterSchema;
  /** Compute the permission operation this tool+input performs (SG-001). */
  operation(input: Record<string, unknown>): Operation;
  execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

function str(input: Record<string, unknown>, key: string): string | undefined {
  const v = input[key];
  return typeof v === 'string' ? v : undefined;
}

function num(input: Record<string, unknown>, key: string): number | undefined {
  // Models also send a number as text: "60000".
  const v = typeof input[key] === 'string' && input[key].trim() !== '' ? Number(input[key]) : input[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function bool(input: Record<string, unknown>, key: string): boolean | undefined {
  const v = input[key];
  return typeof v === 'boolean' ? v : undefined;
}

/** Recursively list file paths under `dir`, skipping symlinks and noisy dirs. */
async function walkFiles(dir: string, signal?: AbortSignal, out: string[] = []): Promise<string[]> {
  signal?.throwIfAborted(); // Stop: a home folder takes minutes
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(full, signal, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

const MAX_GREP_MATCHES = 200;
const MAX_SEARCH_RESULTS = 500;

/** read — read a file's contents (relative to root). */
const readTool: Tool = {
  name: 'read',
  description:
    'Read the contents of a file. `path` is relative to the project root. For a big file, read a part with `offset` and `limit`.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the project root.' },
      offset: { type: 'number', description: 'First line to read, from 1 (optional).' },
      limit: { type: 'number', description: 'How many lines to read (optional).' },
    },
    required: ['path'],
  },
  operation: (input) => ({ kind: 'file', target: str(input, 'path') ?? '', action: 'read' }),
  async execute(input, ctx) {
    const path = str(input, 'path');
    if (path === undefined) return { ok: false, output: '', error: 'read: `path` is required' };
    try {
      const abs = ctx.sandbox.resolveExistingWithinRoot(path);
      const content = textOf(await readFile(abs));
      const [offset, limit] = [num(input, 'offset'), num(input, 'limit')];
      if (offset === undefined && limit === undefined) return { ok: true, output: content };
      const lines = content.split('\n');
      const from = Math.max(1, Math.floor(offset ?? 1));
      if (from > lines.length) return { ok: false, output: '', error: `read: the file has only ${lines.length} lines` };
      const part = lines.slice(from - 1, limit === undefined ? undefined : from - 1 + Math.max(1, Math.floor(limit)));
      return {
        ok: true,
        output: `[lines ${from} to ${from + part.length - 1} of ${lines.length}]\n${part.join('\n')}`,
      };
    } catch (err) {
      return { ok: false, output: '', error: `read failed: ${String(err)}` };
    }
  },
};

/** write — create or overwrite a file (relative to root). */
const writeTool: Tool = {
  name: 'write',
  description: 'Create or overwrite a file with the given content. `path` is relative to the project root.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the project root.' },
      content: { type: 'string', description: 'Full file content to write.' },
    },
    required: ['path', 'content'],
  },
  operation: (input) => ({ kind: 'file', target: str(input, 'path') ?? '', action: 'write' }),
  async execute(input, ctx) {
    const path = str(input, 'path');
    const content = str(input, 'content');
    if (path === undefined || content === undefined)
      return { ok: false, output: '', error: 'write: `path` and `content` are required' };
    try {
      const abs = ctx.sandbox.resolveWithinRoot(path);
      await mkdir(resolve(abs, '..'), { recursive: true });
      await writeFile(abs, content, 'utf8');
      return { ok: true, output: `Wrote ${content.length} chars to ${path}` };
    } catch (err) {
      return { ok: false, output: '', error: `write failed: ${String(err)}` };
    }
  },
};

/** edit — replace text in an existing file (relative to root). */
const editTool: Tool = {
  name: 'edit',
  description:
    'Replace `oldText` with `newText` in a file. `path` is relative to the project root. `oldText` must be in the file only once; `replaceAll` replaces every occurrence.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the project root.' },
      oldText: { type: 'string', description: 'Exact text to find.' },
      newText: { type: 'string', description: 'Text to replace it with.' },
      replaceAll: { type: 'boolean', description: 'Replace all occurrences (default false).' },
    },
    required: ['path', 'oldText', 'newText'],
  },
  operation: (input) => ({ kind: 'file', target: str(input, 'path') ?? '', action: 'write' }),
  async execute(input, ctx) {
    const path = str(input, 'path');
    let oldText = str(input, 'oldText');
    let newText = str(input, 'newText');
    const replaceAll = bool(input, 'replaceAll') ?? false;
    if (path === undefined || oldText === undefined || newText === undefined)
      return { ok: false, output: '', error: 'edit: `path`, `oldText`, and `newText` are required' };
    if (oldText === '') return { ok: false, output: '', error: 'edit: `oldText` must not be empty' };
    try {
      const abs = ctx.sandbox.resolveExistingWithinRoot(path);
      const data = await readFile(abs);
      const original = textOf(data);
      if (original.includes('\r\n') && !/(?<!\r)\n/.test(original)) {
        // A file from Windows, and models write `\n`: keep the line ends of the file.
        [oldText, newText] = [oldText, newText].map((t) => t.replace(/\r?\n/g, '\r\n')) as [string, string];
      }
      if (!original.includes(oldText)) {
        return { ok: false, output: '', error: 'edit: `oldText` not found in file' };
      }
      const times = original.split(oldText).length - 1;
      if (times > 1 && !replaceAll)
        return {
          ok: false,
          output: '',
          error: `edit: \`oldText\` is in the file ${times} times. Add more lines around it, or set \`replaceAll\`.`,
        };
      // A function replacer keeps `newText` literal: a string replacer would
      // expand `$$`, `$&`, `$'` (common in shell code) and corrupt the file.
      const updated = replaceAll ? original.split(oldText).join(newText) : original.replace(oldText, () => newText!);
      await writeFile(abs, updated, encodingOf(data));
      return { ok: true, output: `Edited ${path}` };
    } catch (err) {
      return { ok: false, output: '', error: `edit failed: ${String(err)}` };
    }
  },
};

/** bash — run a shell command inside the sandbox (SG-002). */
const bashTool: Tool = {
  name: 'bash',
  description:
    'Run a shell command inside the sandbox. The command is confined to the project root and refuses to run without an isolation backend. It gets no keyboard input. End a server with ` &` to go on while it runs.' +
    (process.platform === 'win32'
      ? ' This is Git Bash on Windows. Write paths as C:/Users/name, and the switches of Windows programs with two slashes: `taskkill //F`.'
      : ''),
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Shell command to run.' },
      cwd: { type: 'string', description: 'Working directory relative to the project root (optional).' },
      timeoutMs: {
        type: 'number',
        description:
          'Time limit in milliseconds (optional). Default: 2 minutes in a chat, else 10 minutes. The command is stopped after it.',
      },
    },
    required: ['command'],
  },
  operation: (input) => ({ kind: 'command', target: str(input, 'command') ?? '', action: 'execute' }),
  async execute(input, ctx) {
    const command = str(input, 'command');
    if (command === undefined) return { ok: false, output: '', error: 'bash: `command` is required' };
    const cwd = str(input, 'cwd');
    const timeoutMs = num(input, 'timeoutMs');
    try {
      const result = await ctx.sandbox.run(command, {
        hideSecrets: !namesSecretFile(command),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
      const parts = [
        `exit ${result.exitCode}`,
        result.stdout ? `stdout:\n${result.stdout}` : '',
        result.stderr ? `stderr:\n${result.stderr}` : '',
      ].filter(Boolean);
      return { ok: result.exitCode === 0, output: parts.join('\n') };
    } catch (err) {
      return { ok: false, output: '', error: `bash failed: ${String(err)}` };
    }
  },
};

/** `*.{ts,md}` as `*.ts` and `*.md`: the glob of the rules has no braces. */
function braces(pattern: string): string[] {
  const m = /^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/s.exec(pattern);
  return m === null || pattern.length > 1_000
    ? [pattern]
    : m[2]!
        .split(',')
        .flatMap((part) => braces(`${m[1]}${part}${m[3]}`))
        .slice(0, 100);
}

/** search — find files matching a glob (relative to root). */
const searchTool: Tool = {
  name: 'search',
  description: 'Find files whose path matches a glob pattern. `pattern` is relative to the project root.',
  parameters: {
    type: 'object',
    properties: { pattern: { type: 'string', description: 'Glob pattern (e.g. `**/*.ts`).' } },
    required: ['pattern'],
  },
  operation: (input) => ({ kind: 'file', target: str(input, 'pattern') ?? '', action: 'read' }),
  async execute(input, ctx) {
    const windows = process.platform === 'win32';
    const given = str(input, 'pattern');
    const pattern = windows && given !== undefined ? nativePath(given.replaceAll('\\', '/')) : given;
    if (pattern === undefined) return { ok: false, output: '', error: 'search: `pattern` is required' };
    try {
      const base = [ctx.root, await realpath(ctx.root)].map((r) => r.split(sep).join('/').replace(/\/?$/, '/'));
      const low = (s: string): string => (windows ? s.toLowerCase() : s);
      const own = base.find((r) => low(pattern).startsWith(low(r)));
      const patterns = braces(own === undefined ? pattern.replace(/^(\.\/)+/, '') : pattern.slice(own.length));
      const files = await walkFiles(ctx.root, ctx.signal);
      const matches = files
        .map((f) => relative(ctx.root, f).split(sep).join('/'))
        .filter((rel) => patterns.some((p) => matchGlob(p, rel)) && (ctx.canRead?.(rel) ?? true))
        .slice(0, MAX_SEARCH_RESULTS);
      return { ok: true, output: matches.length > 0 ? matches.join('\n') : 'No files matched.' };
    } catch (err) {
      return { ok: false, output: '', error: `search failed: ${String(err)}` };
    }
  },
};

/** grep — search file contents for a regex (relative to root). */
const grepTool: Tool = {
  name: 'grep',
  description:
    'Search file contents for a regular expression. `pattern` is a regex; `path` optionally limits the search to a subdirectory or a file. Files that hold keys, such as .env, are skipped.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression to search for.' },
      path: { type: 'string', description: 'Optional subdirectory or file (relative to root) to search within.' },
    },
    required: ['pattern'],
  },
  operation: (input) => ({ kind: 'file', target: str(input, 'path') ?? '**', action: 'read' }),
  async execute(input, ctx) {
    const pattern = str(input, 'pattern');
    if (pattern === undefined) return { ok: false, output: '', error: 'grep: `pattern` is required' };
    let regex: RegExp;
    try {
      // `(?i)` at the start is how grep, Python and Rust say "any case".
      const anyCase = pattern.startsWith('(?i)');
      regex = new RegExp(anyCase ? pattern.slice(4) : pattern, anyCase ? 'i' : '');
    } catch (err) {
      return { ok: false, output: '', error: `grep: invalid regex: ${String(err)}` };
    }
    const sub = str(input, 'path');
    let searchRoot: string;
    let root = ctx.root;
    try {
      searchRoot = sub === undefined ? root : ctx.sandbox.resolveExistingWithinRoot(sub);
      if (sub !== undefined) root = await realpath(root); // `searchRoot` is a real path: compare like with like.
    } catch (err) {
      return { ok: false, output: '', error: `grep failed: ${String(err)}` };
    }
    try {
      const files = (await stat(searchRoot)).isFile() ? [searchRoot] : await walkFiles(searchRoot, ctx.signal);
      const lines: string[] = [];
      for (const file of files) {
        ctx.signal?.throwIfAborted();
        const rel = relative(root, file).split(sep).join('/');
        // Denied files are never opened. Nor are files that hold keys: `read` asks for each of those.
        if (secretFile.test(rel) || !(ctx.canRead?.(rel) ?? true)) continue;
        let content: string;
        try {
          content = textOf(await readFile(file));
        } catch {
          continue; // binary or unreadable
        }
        const rows = content.split(/\r?\n/); // `$` must find the end of a line in a file from Windows too
        for (let i = 0; i < rows.length; i++) {
          if (regex.test(rows[i]!)) {
            lines.push(`${rel}:${i + 1}:${rows[i]!.trim()}`);
            if (lines.length >= MAX_GREP_MATCHES) break;
          }
        }
        if (lines.length >= MAX_GREP_MATCHES) break;
      }
      return { ok: true, output: lines.length > 0 ? lines.join('\n') : 'No matches.' };
    } catch (err) {
      return { ok: false, output: '', error: `grep failed: ${String(err)}` };
    }
  },
};

/** The six built-in tools (RT-002). */
export const BUILTIN_TOOLS: readonly Tool[] = [readTool, writeTool, editTool, bashTool, searchTool, grepTool];

/**
 * Optional approval callback for `approval-required` operations. May be async
 * (e.g. an editor permission round-trip over ACP).
 */
/** `true` = approved and remembered for this runtime; `'once'` = approved for this one call only. */
export type ApprovalAnswer = boolean | 'once';
export type Approver = (op: Operation, reason?: string) => ApprovalAnswer | Promise<ApprovalAnswer>;

export interface ToolExecutorOptions {
  readonly chat?: {
    mode: ApprovalMode;
    policy: PolicyEngine;
    origins: ReadonlySet<string>;
    audit: AuditLog;
    /** Kept by the chat, so "Always allow" lasts longer than one turn. */
    grants?: Set<string> | undefined;
  };
  /** The project root. All file paths are resolved relative to this. */
  readonly root: string;
  /** File-scoping + command isolation (SG-002). */
  readonly sandbox: Sandbox;
  /** Permission policy (SG-001), or the central policy engine (SG-004). */
  readonly permissions: PermissionChecker;
  /** Tools to register. Defaults to the six built-ins. */
  readonly tools?: readonly Tool[];
  /**
   * Callback for `approval-required` operations. When it returns true the
   * operation is approved and proceeds; otherwise it is denied. When omitted,
   * approval-required operations are denied (default-deny).
   */
  readonly approver?: Approver;
}

/**
 * Executes tools behind the permission + sandbox boundary (RT-002, SG-001,
 * SG-002).
 */
/**
 * What the policy says in a chat. Without any rule about the internet, the approval mode decides (it
 * asks), so a web MCP server works. A deny rule and strict mode always win.
 */
function chatPolicy(policy: PolicyEngine, op: Operation): PermissionDecision {
  const { decision, layer } = policy.evaluate(op, true);
  const silent = decision === 'deny' && layer === undefined;
  return silent && op.kind === 'network' && policy.effective.mode !== 'strict' ? 'allow' : decision;
}

export class ToolExecutor {
  private readonly tools: Map<string, Tool>;
  private readonly chat: ToolExecutorOptions['chat'];
  private readonly grants: Set<string>;
  private readonly ctx: ToolContext;
  private readonly permissions: PermissionChecker;
  private readonly approver: Approver | undefined;

  constructor(options: ToolExecutorOptions) {
    this.permissions = options.permissions;
    this.chat = options.chat;
    this.grants = options.chat?.grants ?? new Set();
    this.ctx = {
      root: resolve(options.root),
      sandbox: options.sandbox,
      canRead: (rel) => this.permissions.isAllowed({ kind: 'file', target: rel, action: 'read' }),
      canReach: (url) => {
        const op: Operation = { kind: 'network', target: url, action: 'browse' };
        const chat = this.chat;
        if (!chat) return this.permissions.isAllowed(op);
        return (
          chat.policy.effective.allowedModes.includes(chat.mode) &&
          chatPolicy(chat.policy, op) === 'allow' &&
          decideMode(chat.mode, op, chat.policy, options.sandbox, chat.origins) === 'allow'
        );
      },
    };
    this.approver = options.approver;
    this.tools = new Map();
    for (const tool of options.tools ?? BUILTIN_TOOLS) {
      this.tools.set(tool.name, tool);
    }
  }

  /** Tool names, in registration order. */
  get toolNames(): readonly string[] {
    return [...this.tools.keys()];
  }

  /** Tool schemas for the model (IN-001 `ToolDefinition`). */
  definitions(): ToolDefinition[] {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  /**
   * Execute a tool by name. Enforces permissions (SG-001) before running.
   * Never throws for policy denials — returns a `ToolResult` with `ok: false`.
   */
  async execute(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (tool === undefined) {
      return { ok: false, output: '', error: `Unknown tool: ${name}` };
    }
    const op = tool.operation(input);
    const chat = this.chat;
    if (chat) {
      const { policy, mode, origins, audit } = chat;
      const effective = policy.effective;
      const remote: Operation | undefined =
        tool.remoteUrl === undefined ? undefined : { kind: 'network', action: 'mcp', target: tool.remoteUrl };
      const operations = remote ? [op, remote] : [op];
      const decisions = operations.map((o) => chatPolicy(policy, o));
      const fail = (error: string): ToolResult => ({ ok: false, output: '', error });
      if (!effective.allowedModes.includes(mode) || decisions.includes('deny'))
        return fail('Policy blocks this action. Check settings.');
      const decide = (o: Operation) =>
        decideMode(
          mode,
          o,
          policy,
          this.ctx.sandbox,
          origins,
          typeof input['cwd'] === 'string' ? input['cwd'] : undefined
        );
      const gated = decideMode('full-auto', op, policy, this.ctx.sandbox, origins) === 'ask';
      const result = remote && !gated ? decide(remote) : decide(op);
      if (result === 'deny') return fail('Plan mode is read-only. Approve the plan to run it.');
      const required = decisions.includes('approval-required');
      const key = JSON.stringify([op.kind, op.action, op.target, input['cwd']]);
      const mustAsk = required || gated || (result === 'ask' && !this.grants.has(key));
      const record = (action: string, outcome: string) =>
        audit.record({ action, outcome, target: op.kind, context: { mode, operation: op.action } });
      if (mustAsk) {
        const answer = await this.approver?.(
          op,
          gated ? 'Sensitive action. Review before allowing.' : 'Approval needed. Review this action.'
        );
        if (!answer || policy.effective !== effective || signal?.aborted) {
          record('approval.decision', 'denied');
          return fail('Action blocked. Review permissions.');
        }
        if (answer === true && !required && !gated && op.kind !== 'tool') this.grants.add(key);
        record('approval.decision', 'approved');
      } else record('approval.auto', 'allowed');
      return tool.execute(input, signal !== undefined ? { ...this.ctx, signal } : this.ctx);
    }
    const decision = this.permissions.evaluate(op);
    if (decision.decision === 'deny') {
      return { ok: false, output: '', error: `Denied by policy: ${decision.reason}` };
    }
    if (decision.decision === 'approval-required') {
      const answer = (await this.approver?.(op, decision.reason)) ?? false;
      if (answer === false) {
        return { ok: false, output: '', error: `Approval required (not granted): ${decision.reason}` };
      }
      // approve() records the grant (audit); 'once' then forgets it before the
      // tool runs, so the next call asks again. execute() does not re-check.
      this.permissions.approve(op.kind, op.target, op.action);
      if (answer === 'once') this.permissions.revoke(op.kind, op.target, op.action);
    }
    return tool.execute(input, signal !== undefined ? { ...this.ctx, signal } : this.ctx);
  }

  /**
   * RT-013 dry run: a call that only reads files runs as normal. Any other
   * call is checked against the policy and described, not run.
   */
  async dryRun(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const op = this.tools.get(name)?.operation(input);
    if (op === undefined || (op.kind === 'file' && op.action === 'read')) return this.execute(name, input, signal);
    const decision = this.permissions.evaluate(op);
    if (decision.decision === 'deny') {
      return { ok: false, output: '', error: `Denied by policy: ${decision.reason}` };
    }
    const ask = decision.decision === 'approval-required' ? ', after approval' : '';
    return { ok: true, output: `dry run: not run. It would ${op.action ?? 'use'} ${op.kind} ${op.target}${ask}.` };
  }
}

/**
 * Expose only some tools (an inherited agent's `tools`, SE-001). The model
 * never sees the others, and a call to one is refused without running.
 */
export class ToolSubsetExecutor implements Executor {
  constructor(
    private readonly inner: Executor,
    private readonly allowed: readonly string[]
  ) {}

  definitions(): ToolDefinition[] {
    return this.inner.definitions().filter((d) => this.allowed.includes(d.name));
  }

  async execute(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    if (!this.allowed.includes(name))
      return { ok: false, output: '', error: `Tool "${name}" is not available to this agent` };
    return this.inner.execute(name, input, signal);
  }
}
