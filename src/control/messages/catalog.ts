export type Notice = {
  id: string;
  text: string;
  details?: string;
  action: { label: string; command?: string; route?: string };
};
type ReadMessage = (key: string) => string;
const pages = new Set([
  'https://github.com/settings/billing',
  'https://chatgpt.com/settings/usage',
  'https://www.kimi.com/code',
]);
export function describeError(error: unknown, step: string, t: ReadMessage): Notice {
  const e = (error && typeof error === 'object' ? error : {}) as {
    code?: unknown;
    name?: unknown;
    status?: unknown;
    statusCode?: unknown;
    message?: unknown;
    retryable?: unknown;
    usageUrl?: unknown;
    brokeOff?: unknown;
    timedOut?: unknown;
  };
  const status = e.status ?? e.statusCode;
  const code = e.code;
  const usage = typeof e.usageUrl === 'string' && pages.has(e.usageUrl) ? e.usageUrl : undefined;
  const chat = step === 'chat';
  const busy =
    chat &&
    (e.retryable === true || e.timedOut === true) &&
    e.brokeOff !== true &&
    (code === 'server' || code === 'network' || code === 'rateLimit');
  const id =
    usage || (chat && code === 'rateLimit' && !busy)
      ? 'limit'
      : busy
        ? 'providerBusy'
        : code === 'budget'
          ? 'budget'
          : code === 'ECONNREFUSED' || code === 'SERVICE_STOPPED'
            ? 'stopped'
            : code === 'auth' || status === 401
              ? 'auth'
              : status === 403 || code === 'EACCES' || code === 'EPERM'
                ? 'denied'
                : code === 'ENOSPC'
                  ? 'storage'
                  : code === 'modelNotFound' || status === 404
                    ? 'model'
                    : code === 'NO_PROVIDER' || code === 'noProvider'
                      ? 'provider'
                      : code === 'network' || code === 'ETIMEDOUT' || status === 503
                        ? 'network'
                        : status === 400 ||
                            // In a chat the provider refused this request: the settings may be fine.
                            (code === 'invalidRequest' && !chat) ||
                            error instanceof SyntaxError ||
                            e.name === 'ZodError'
                          ? 'invalid'
                          : e.name === 'KillSwitchEngaged'
                            ? 'killed'
                            : 'unknown';
  const entry: Record<string, [string, string, string]> = {
    unknown: ['msg.unknown', 'setup.retry', 'retry'],
    stopped: ['msg.stopped', 'msg.start', 'uas serve --background'],
    auth: ['msg.auth', 'setup.signIn', '/settings/providers'],
    denied: ['msg.denied', 'setup.details', '/settings/permissions'],
    storage: ['msg.storage', 'setup.details', 'uas doctor'],
    providerBusy: ['msg.providerBusy', 'setup.retry', 'retry'],
    network: ['msg.network', 'setup.retry', 'retry'],
    invalid: ['msg.invalid', 'setup.again', 'uas setup'],
    model: ['msg.model', 'setup.model', '/settings/providers'],
    provider: ['msg.provider', 'setup.provider', '/settings/providers'],
    killed: ['orgView.engagedNote', 'orgView.release', 'uas kill --release'],
    budget: ['msg.budget', 'chat.cmd.settings', '/settings/general'],
    limit: ['msg.limit', 'msg.usage', usage ?? '/settings/providers'],
  };
  const [key, label, dest] = entry[id]!;
  const text = t(key).replace('{step}', t(/setup|setting up/i.test(step) ? 'msg.setup' : 'msg.running'));
  const action = { label: t(label), ...(dest.startsWith('uas ') ? { command: dest } : { route: dest }) };
  // Only known technical diagnostics may cross the UI boundary.
  const details =
    typeof code === 'string' &&
    ['ECONNREFUSED', 'EACCES', 'EPERM', 'ENOSPC', 'ETIMEDOUT', 'ENOENT', 'ENOTFOUND'].includes(code)
      ? code
      : typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600
        ? 'HTTP ' + status
        : undefined;
  return { id, text, action, ...(details ? { details } : {}) };
}
