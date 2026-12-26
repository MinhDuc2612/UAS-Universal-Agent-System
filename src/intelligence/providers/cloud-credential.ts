import { inspect } from 'node:util';
import { cloudLogin, cloudFields, type CloudFields, type CloudId } from '../../runtime/cloud-settings.js';
import { runKeychainHelper, type CommandRunner } from '../../security/token-store.js';
import type { ProviderAuth } from './auth.js';

export class AwsCredentials {
  constructor(
    readonly accessKeyId: string,
    readonly secretAccessKey: string,
    readonly sessionToken?: string
  ) {}
  toJSON() {
    return '[AWS credentials]';
  }
  [inspect.custom]() {
    return this.toJSON();
  }
}
const tools = {
  azure: ['Azure', 'az', 'Azure CLI', 'https://aka.ms/installazurecli'],
  bedrock: ['AWS', 'aws', 'AWS CLI', 'https://aws.amazon.com/cli/'],
  google: ['Google', 'gcloud', 'Google Cloud CLI', 'https://cloud.google.com/sdk/docs/install'],
} as const;
function secret(value: unknown): string {
  if (typeof value !== 'string' || !/^\S+$/.test(value)) throw new Error('Invalid credential');
  return value;
}
export class CloudCredential implements ProviderAuth {
  readonly kind = 'subscription';
  private value: string | AwsCredentials | undefined;
  private refreshAt = 0;
  private loading: Promise<void> | undefined;
  constructor(
    readonly id: CloudId,
    private readonly fields: CloudFields,
    private readonly run: CommandRunner = runKeychainHelper,
    private readonly now: () => number = Date.now
  ) {
    cloudFields(id, fields);
  }
  toJSON() {
    return '[CloudCredential]';
  }
  [inspect.custom]() {
    return this.toJSON();
  }
  get(): Promise<void> {
    if (this.value !== undefined && this.now() < this.refreshAt) return Promise.resolve();
    return (this.loading ??= this.load().finally(() => {
      this.loading = undefined;
    }));
  }
  reset() {
    this.value = undefined;
    this.refreshAt = 0;
  }
  headers(): Record<string, string> {
    if (this.value instanceof AwsCredentials) return {};
    if (!this.value) throw new Error('Cloud sign-in required');
    return { authorization: 'Bearer ' + this.value };
  }
  aws(): AwsCredentials {
    if (!(this.value instanceof AwsCredentials)) throw new Error('AWS sign-in required');
    return this.value;
  }
  private async load() {
    const { id, fields } = this;
    const [name, program, label, url] = tools[id === 'azure' || id === 'bedrock' ? id : 'google'];
    const args =
      id === 'azure'
        ? [
            'account',
            'get-access-token',
            '--scope',
            fields.scope ?? 'https://cognitiveservices.azure.com/.default',
            '--output',
            'json',
          ]
        : id === 'bedrock'
          ? [
              'configure',
              'export-credentials',
              '--format',
              'process',
              ...(fields.profile ? ['--profile', fields.profile] : []),
            ]
          : ['auth', 'print-access-token'];
    try {
      const { code, stdout } = await this.run(program, args);
      if (code !== 0) throw new Error();
      const now = this.now();
      if (program === 'gcloud') {
        this.value = secret(stdout.trim());
        this.refreshAt = now + 180000;
        return;
      }
      const data = JSON.parse(stdout) as Record<string, unknown>;
      const raw = data.Expiration ?? data.expires_on ?? data.expiresOn;
      const expiry =
        raw === undefined ? undefined : /^\d+$/.test(String(raw)) ? Number(raw) * 1000 : Date.parse(String(raw));
      if (expiry !== undefined && (!Number.isFinite(expiry) || expiry <= now)) throw new Error();
      this.refreshAt = expiry === undefined ? now + (id === 'bedrock' ? 900000 : 180000) : expiry - 300000;
      this.value =
        id === 'azure'
          ? secret(data.accessToken ?? data.access_token)
          : new AwsCredentials(
              secret(data.AccessKeyId),
              secret(data.SecretAccessKey),
              data.SessionToken === undefined ? undefined : secret(data.SessionToken)
            );
    } catch (error) {
      this.reset();
      const missing = (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
      const message = missing
        ? program + ' is not installed. Install the ' + label + ' at ' + url
        : name + ' sign-in needed: run ' + cloudLogin(id, fields) + '.';
      throw { code: 'auth', message, retryable: false };
    }
  }
}
