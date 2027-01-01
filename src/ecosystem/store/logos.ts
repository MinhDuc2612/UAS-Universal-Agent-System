/**
 * UAS — Logos for the Store. The public list has thousands of servers, so their logos are not in the app: UAS gets
 * one when its card shows, and keeps it on this computer. The addresses come from strangers, so UAS asks only
 * `https` on public addresses, takes small files, and keeps only what is a picture.
 */
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { get } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { join } from 'node:path';
import { renameSync } from '../../infrastructure/files.js';

const MAX_BYTES = 512 * 1024;
const ALL_MS = 10_000;
const DAY_MS = 86_400_000;
const KEEP_MS = 30 * DAY_MS;

/** Networks that are not the public internet: this computer, the home network, cloud machines' own addresses. */
const inside = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const)
  inside.addSubnet(net, bits, 'ipv4');
/** Public IPv6 is `2000::/3`. Inside it, 6to4 and NAT64-like ranges can carry an inside IPv4 address. */
const outside6 = new BlockList();
outside6.addSubnet('2000::', 3, 'ipv6');
const tunnel6 = new BlockList();
tunnel6.addSubnet('2002::', 16, 'ipv6');
tunnel6.addSubnet('2001::', 32, 'ipv6');

export function isPublic(address: string): boolean {
  if (isIP(address) === 4) return !inside.check(address, 'ipv4');
  return isIP(address) === 6 && outside6.check(address, 'ipv6') && !tunnel6.check(address, 'ipv6');
}

/** The check is on the address that is really used, so a name cannot change its address after it. */
const publicLookup: LookupFunction = (host, options, done) =>
  lookup(host, { ...options, all: true }, (err, found) => {
    if (err !== null) return done(err, '');
    const safe = found.filter((a) => isPublic(a.address));
    const [first] = safe;
    if (first === undefined) return done(new Error('not a public address'), '');
    if (options.all === true) return done(null, safe);
    done(null, first.address, first.family);
  });

export interface Fetched {
  readonly url: string;
  readonly body: Buffer;
}
/** GET a public address. Undefined: anything went wrong. Tests give their own. */
export type LogoGet = (url: string, signal: AbortSignal) => Promise<Fetched | undefined>;

export const publicGet: LogoGet = async (url, signal) => {
  let next = url;
  for (let hop = 0; hop < 4; hop++) {
    if (!URL.canParse(next)) return undefined;
    const at = new URL(next);
    // An address written as numbers skips the lookup, so it is refused here.
    if (
      at.protocol !== 'https:' ||
      at.port !== '' ||
      at.username !== '' ||
      isIP(at.hostname.replace(/^\[|\]$/g, '')) !== 0
    )
      return undefined;
    const answer = await new Promise<Buffer | string | undefined>((done) => {
      const none = (): void => done(undefined);
      const req = get(at, { lookup: publicLookup, signal, headers: { 'user-agent': 'uas', accept: '*/*' } }, (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location !== undefined) {
          const { location } = res.headers;
          res.destroy();
          return done(URL.canParse(location, at.href) ? new URL(location, at).href : undefined);
        }
        if (status !== 200) {
          res.destroy();
          return none();
        }
        const parts: Buffer[] = [];
        let size = 0;
        res.on('data', (part: Buffer) => {
          size += part.length;
          parts.push(part);
          // The icon links of a page are at its top, so the start is enough. A cut picture is refused by `logoKind`.
          if (size > MAX_BYTES) {
            done(Buffer.concat(parts));
            res.destroy();
          }
        });
        res.on('end', () => done(Buffer.concat(parts)));
        res.on('error', none);
      });
      req.on('error', none);
    });
    if (typeof answer !== 'string') return answer === undefined ? undefined : { url: at.href, body: answer };
    next = answer;
  }
  return undefined;
};

/** The content type of a picture, from its first bytes. Undefined: no picture, or too big. */
export function logoKind(file: Buffer): string | undefined {
  if (file.length > MAX_BYTES) return undefined;
  const head = file.toString('latin1', 0, 12);
  if (head.startsWith('\x89PNG')) return 'image/png';
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (head.startsWith('GIF8')) return 'image/gif';
  if (head.startsWith('RIFF') && head.endsWith('WEBP')) return 'image/webp';
  if (head.startsWith('\x00\x00\x01\x00')) return 'image/x-icon';
  const text = file.toString('utf8', 0, 2000).trimStart();
  return /^(?:<\?xml|<!--|<!DOCTYPE svg|<svg)/i.test(text) && /<svg[\s>]/i.test(text) ? 'image/svg+xml' : undefined;
}

/** Where a logo can be, the best first. `page`: a website, its own icon is asked. */
export type LogoPlace = { readonly picture: string } | { readonly page: string };

/** The picture of a GitHub account. */
export const githubLogo = (owner: string): LogoPlace[] =>
  /^[A-Za-z0-9-]{1,39}$/.test(owner) ? [{ picture: `https://github.com/${owner}.png?size=96` }] : [];

export interface LogoFacts {
  readonly name: string;
  readonly websiteUrl?: string | undefined;
  readonly repository?: { readonly url?: string | undefined } | undefined;
  readonly icons?: readonly { readonly src: string; readonly theme?: string | undefined }[] | undefined;
}
/** For a server of the public list: its own icon, its website, the site its name is checked for, its GitHub account. */
export function serverLogos({ name, websiteUrl, repository, icons = [] }: LogoFacts): LogoPlace[] {
  const space = (name.split('/')[0] ?? '').split('.');
  const byGithub = space[0] === 'io' && space[1] === 'github';
  const ownerOf = (url = ''): string | undefined => /^https:\/\/github\.com\/([\w-]+)/.exec(url)?.[1];
  const owner = ownerOf(repository?.url) ?? ownerOf(websiteUrl) ?? (byGithub ? space[2] : undefined);
  const site = websiteUrl !== undefined && ownerOf(websiteUrl) === undefined ? websiteUrl : undefined;
  // The tile is light, so an icon for a dark page comes last.
  const own = [...icons].sort((a, b) => Number(a.theme === 'dark') - Number(b.theme === 'dark')).slice(0, 2);
  // `com.example.mcp` is checked for mcp.example.com; the website is example.com.
  const checked = space.filter((part, i) => i < 2 || !['mcp', 'api'].includes(part)).reverse();
  return [
    ...own.map((i) => ({ picture: i.src })),
    ...(site !== undefined ? [{ page: site }] : []),
    ...(byGithub || space.length < 2 ? [] : [{ page: `https://${checked.join('.')}` }]),
    ...(owner !== undefined ? githubLogo(owner) : []),
  ];
}

/** The icon links of a web page. */
export function iconLinks(html: string, url: string): string[] {
  return [...html.matchAll(/<link\b[^>]{0,2000}>/gi)]
    .filter(([tag]) => /\brel\s*=\s*["']?[^"'>]*\bicon\b/i.test(tag) && !/mask-icon/i.test(tag))
    .flatMap(([tag]) => {
      const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
      const to = (href?.[1] ?? href?.[2] ?? href?.[3] ?? '').replaceAll('&amp;', '&');
      return to !== '' && URL.canParse(to, url) ? [new URL(to, url).href] : [];
    })
    .slice(0, 3);
}

export class Logos {
  private readonly asked = new Map<string, Promise<Buffer | undefined>>();
  constructor(
    private readonly dir: string,
    private readonly get: LogoGet = publicGet
  ) {}

  /** The logo for `key`, from this computer or from the first place that has one. A miss is kept for a day. */
  async find(key: string, places: () => Promise<readonly LogoPlace[]>): Promise<Buffer | undefined> {
    const file = join(this.dir, createHash('sha256').update(key).digest('hex'));
    try {
      const { size, mtimeMs } = statSync(file);
      if (Date.now() - mtimeMs < (size === 0 ? DAY_MS : KEEP_MS)) return size === 0 ? undefined : readFileSync(file);
    } catch {
      // Not here yet.
    }
    const running = this.asked.get(key);
    if (running !== undefined) return running;
    const work = this.first(places)
      .then((logo) => {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        writeFileSync(`${file}.tmp`, logo ?? '', { mode: 0o600 });
        renameSync(`${file}.tmp`, file);
        return logo;
      })
      .finally(() => this.asked.delete(key));
    this.asked.set(key, work);
    return work;
  }

  private async first(places: () => Promise<readonly LogoPlace[]>): Promise<Buffer | undefined> {
    const signal = AbortSignal.timeout(ALL_MS);
    const picture = async (url: string): Promise<Buffer | undefined> => {
      const body = (await this.get(url, signal))?.body;
      return body !== undefined && logoKind(body) !== undefined ? body : undefined;
    };
    for (const place of await places()) {
      if (signal.aborted) return undefined;
      if ('picture' in place) {
        const logo = await picture(place.picture);
        if (logo !== undefined) return logo;
        continue;
      }
      const page = await this.get(place.page, signal);
      const base = page?.url ?? place.page;
      const links = page === undefined ? [] : iconLinks(page.body.toString('utf8'), base);
      const known = URL.canParse(base) ? [new URL('/favicon.ico', base).href] : [];
      for (const url of [...links, ...known]) {
        const logo = await picture(url);
        if (logo !== undefined) return logo;
      }
    }
    return undefined;
  }
}
