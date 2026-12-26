import { createHash, createHmac } from 'node:crypto';
import type { CloudCredential, AwsCredentials } from './cloud-credential.js';
import type { FetchFn } from './http.js';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const mac = (key: string | Buffer, s: string) => createHmac('sha256', key).update(s).digest();
export function signHeaders({
  method,
  url,
  headers,
  body,
  region,
  service,
  creds,
  now,
}: {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  region: string;
  service: string;
  creds: AwsCredentials;
  now: Date;
}): Record<string, string> {
  const target = new URL(url);
  // ponytail: Bedrock Messages only. Add canonical URI encoding and sorted query support before generalizing.
  if (
    target.protocol !== 'https:' ||
    target.username ||
    target.password ||
    !/^[/A-Za-z0-9._-]+$/.test(target.pathname) ||
    target.search ||
    target.hash
  )
    throw new Error('Unsupported signing URL');
  const amz = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amz.slice(0, 8);
  const signed: Record<string, string> = { 'x-amz-date': amz };
  if (creds.sessionToken) signed['x-amz-security-token'] = creds.sessionToken;
  const canonical: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...headers, host: target.host, ...signed }))
    canonical[k.toLowerCase()] = v.trim().replace(/\s+/g, ' ');
  const names = Object.keys(canonical).sort();
  const list = names.join(';');
  const request = [
    method,
    target.pathname,
    '',
    names.map((k) => k + ':' + canonical[k] + '\n').join(''),
    list,
    hash(body),
  ].join('\n');
  const scope = [date, region, service, 'aws4_request'];
  const toSign = ['AWS4-HMAC-SHA256', amz, scope.join('/'), hash(request)].join('\n');
  let key: Buffer = Buffer.from('AWS4' + creds.secretAccessKey);
  for (const part of scope) key = mac(key, part);
  signed.authorization =
    'AWS4-HMAC-SHA256 Credential=' +
    creds.accessKeyId +
    '/' +
    scope.join('/') +
    ', SignedHeaders=' +
    list +
    ', Signature=' +
    mac(key, toSign).toString('hex');
  return signed;
}
export function sigv4Fetch(auth: CloudCredential, region: string, service: string, inner: FetchFn): FetchFn {
  return (url, init) => {
    const headers = init?.headers ?? {};
    const signed = signHeaders({
      method: init?.method ?? 'GET',
      url,
      headers,
      body: init?.body ?? '',
      region,
      service,
      creds: auth.aws(),
      now: new Date(),
    });
    return inner(url, { ...init, headers: { ...headers, ...signed } });
  };
}
