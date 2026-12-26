import { isAbsolute, join } from 'node:path';
import { plainPath, type Operation } from './permissions.js';
import type { PolicyEngine } from './policy-engine.js';
import { SECRET_NAMES, type Sandbox } from './sandbox.js';

export const APPROVAL_MODES = ['ask', 'auto-edit', 'auto', 'plan', 'full-auto'] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

export function safeOrigin(target: string): string | undefined {
  try {
    const u = new URL(target);
    if (['http:', 'https:'].includes(u.protocol) && !u.username && !u.password) return u.origin;
  } catch {
    return undefined;
  }
  return undefined;
}

/** Files that hold keys. Every mode asks before it opens one, with the file tool or with a command. */
export const secretFile = new RegExp(`(^|/)${SECRET_NAMES}$`, 'i');

/**
 * Does a shell command name a secret file? It reads the words only. What a glob or `rg --hidden` opens
 * without a name, the sandbox blocks on macOS (`hideSecrets`); elsewhere UAS asks (`mayOpenSecret`).
 */
export const namesSecretFile = (cmd: string): boolean =>
  cmd
    .replaceAll('\\', '/')
    .split(/[\s'"`;|&<>(){}=:,]+/)
    .some((word) => secretFile.test(plainPath(word)));

function readOnly(cmd: string, sandbox: Sandbox, cwd = ''): boolean {
  // Only literal arguments. Unknown switches, shell expansion and redirection fail closed.
  if (!/^[a-zA-Z0-9_./,:= +@-]+$/.test(cmd)) return false;
  const [bin, ...args] = cmd.trim().split(/ +/);
  if (bin === 'rg' && sandbox.mayOpenSecret(cmd)) return false;
  const switches = args.filter((arg) => arg.startsWith('-'));
  // Each other word may be a path: it must stay in the project and must not name a secret file.
  for (const arg of args) {
    if (arg.startsWith('-')) continue;
    if (secretFile.test(arg)) return false;
    try {
      sandbox.resolveWithinRoot(isAbsolute(arg) ? arg : join(cwd, arg));
    } catch {
      return false;
    }
  }
  switch (bin) {
    case 'ls':
    case 'cat':
    case 'rg':
      return switches.every((s) => /^-[laAinhrRvFc]+$/.test(s) || s === '--' || s === '--files');
    case 'grep': // No -r: unlike rg, it also reads hidden files such as .env.
      return switches.every((s) => /^-[inhvFcl]+$/.test(s) || s === '--');
    case 'find':
      return switches.every((s) =>
        ['-name', '-iname', '-type', '-maxdepth', '-mindepth', '-print', '-print0'].includes(s)
      );
    case 'git':
      return (
        ['status', 'log', 'diff'].includes(args[0] ?? '') &&
        switches.every((s) => /^(?:--(?:stat|short|oneline|cached|staged|name-only)?|-[0-9]+)$/.test(s))
      );
    default:
      return false;
  }
}

const scripts =
  /^(?:npm (?:test|run (?:test|lint|build|typecheck))|(?:yarn|pnpm|bun) (?:run )?(?:test|lint|build|typecheck))$/;
const sensitive =
  /(?:^|[^a-z0-9])(?:keys?|secrets?|tokens?|credentials?|password|money|payments?|charge|purchase|transfer|install|uninstall|publish|deploy|push|config|drop|delete|reset|rm|rmdir|sudo|npx)(?:$|[^a-z0-9])/i;

export function decideMode(
  mode: ApprovalMode,
  op: Operation,
  policy: PolicyEngine,
  sandbox: Sandbox,
  origins: ReadonlySet<string>,
  cwd?: string,
  platform: NodeJS.Platform = process.platform
): 'allow' | 'ask' | 'deny' {
  const { kind, target, action } = op;
  const path = plainPath(target, platform).replaceAll('\\', '/');
  const file = kind === 'file';
  const edit = file && (action === 'write' || action === 'delete');
  const gated =
    kind === 'config' ||
    policy.effective.gatedOps.includes(action ?? '') ||
    (edit && policy.checkConfigWrite(path).protected) ||
    // `ID_RSA~1` is the short name that Windows gives a file: it hides the real one.
    (file && (secretFile.test(path) || (platform === 'win32' && /~\d/.test(path)))) ||
    (!file &&
      (sensitive.test(action ?? '') ||
        sensitive.test(target) ||
        (kind === 'command' && /\b(?:npm (?:i|ci)|(?:pnpm|yarn|bun) add|pip3? install)\b/i.test(target)))) ||
    ((kind === 'tool' || kind === 'command') && policy.effective.gatedOps.includes(target));
  if (gated) return 'ask';
  if (file && action === 'read') return 'allow';
  if (mode === 'plan') {
    if (kind === 'network') return 'ask';
    return kind === 'command' && readOnly(target, sandbox, cwd) ? 'allow' : 'deny';
  }
  if (mode === 'full-auto')
    return kind === 'command' && (namesSecretFile(target) || sandbox.mayOpenSecret(target)) ? 'ask' : 'allow';
  if (mode === 'ask') return 'ask';
  if (edit) {
    try {
      sandbox.resolveWithinRoot(target);
      return 'allow';
    } catch {
      return 'ask';
    }
  }
  if (mode === 'auto') {
    if (kind === 'command' && (readOnly(target, sandbox, cwd) || ((!cwd || cwd === '.') && scripts.test(target))))
      return 'allow';
    if (kind === 'network' && origins.has(safeOrigin(target) ?? '')) return 'allow';
  }
  return 'ask';
}
