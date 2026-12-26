import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  githubLogo,
  iconLinks,
  isPublic,
  logoKind,
  Logos,
  publicGet,
  serverLogos,
  type LogoGet,
} from '../../src/ecosystem/store/logos.js';

const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');

describe('where a logo comes from', () => {
  it('its own icon, its website, the site its name is checked for, then its GitHub account', () => {
    const icons = [{ src: 'https://a.example/dark.png', theme: 'dark' }, { src: 'https://a.example/i.png' }];
    const repository = { url: 'https://github.com/acme/mcp' };
    expect(serverLogos({ name: 'com.acme.mcp/x', websiteUrl: 'https://acme.example/docs', repository, icons })).toEqual(
      [
        { picture: 'https://a.example/i.png' },
        { picture: 'https://a.example/dark.png' },
        { page: 'https://acme.example/docs' },
        { page: 'https://acme.com' },
        ...githubLogo('acme'),
      ]
    );
    // The GitHub page of a project has GitHub's logo, not the project's.
    expect(serverLogos({ name: 'io.github.jo/x', websiteUrl: 'https://github.com/jo/x' })).toEqual(githubLogo('jo'));
    expect(githubLogo('../x')).toEqual([]);
  });

  it('reads the icon links of a page', () => {
    const html = `<link rel="stylesheet" href="/icon.css"><link rel="mask-icon" href="/m.svg">
      <link rel="shortcut icon" href=/a.ico><link href='b.png?x=1&amp;y=2' rel='apple-touch icon'>`;
    expect(iconLinks(html, 'https://a.example/docs/')).toEqual([
      'https://a.example/a.ico',
      'https://a.example/docs/b.png?x=1&y=2',
    ]);
  });
});

describe('safety', () => {
  it('knows which addresses are inside', () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.20.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0'])
      expect(isPublic(a), a).toBe(false);
    for (const a of ['::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', 'x'])
      expect(isPublic(a), a).toBe(false);
    expect(isPublic('140.82.112.3')).toBe(true);
    expect(isPublic('2606:4700::1111')).toBe(true);
  });

  it('asks only https on the normal port, and never this computer', async () => {
    const signal = AbortSignal.timeout(3000);
    for (const url of ['http://a.example/', 'https://127.0.0.1/', 'https://[::1]/', 'https://2130706433/', 'x'])
      expect(await publicGet(url, signal), url).toBeUndefined();
    expect(await publicGet('https://localhost/', signal)).toBeUndefined();
    expect(await publicGet('https://a.example:8443/', signal)).toBeUndefined();
  });

  it('keeps only small pictures', () => {
    expect(logoKind(SVG)).toBe('image/svg+xml');
    expect(logoKind(Buffer.from('<!DOCTYPE html><html><svg></svg></html>'))).toBeUndefined();
    expect(logoKind(Buffer.from('not found'))).toBeUndefined();
    expect(logoKind(Buffer.concat([SVG, Buffer.alloc(600_000)]))).toBeUndefined();
  });
});

describe('Logos', () => {
  let dir: string;
  let asked: string[];
  const web: Record<string, string | Buffer> = {
    'https://a.example/broken.png': 'sorry',
    'https://a.example/': '<link rel="icon" href="/i.svg">',
    'https://a.example/i.svg': SVG,
  };
  const get: LogoGet = async (url) => {
    asked.push(url);
    const body = web[url];
    return body === undefined ? undefined : { url, body: Buffer.from(body) };
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'uas-logos-'));
    asked = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('goes on to the next place, and asks the web only once', async () => {
    const places = async () => [{ picture: 'https://a.example/broken.png' }, { page: 'https://a.example/' }];
    const logos = new Logos(dir, get);
    const [one, two] = await Promise.all([logos.find('a', places), logos.find('a', places)]);
    expect(one).toEqual(SVG);
    expect(two).toEqual(SVG);
    expect(asked).toEqual(['https://a.example/broken.png', 'https://a.example/', 'https://a.example/i.svg']);
    expect(await new Logos(dir, get).find('a', places)).toEqual(SVG);
    expect(asked).toHaveLength(3);
  });

  it('remembers that there is none', async () => {
    const places = async () => [{ picture: 'https://a.example/gone.png' }];
    expect(await new Logos(dir, get).find('b', places)).toBeUndefined();
    expect(await new Logos(dir, get).find('b', places)).toBeUndefined();
    expect(asked).toHaveLength(1);
  });
});
