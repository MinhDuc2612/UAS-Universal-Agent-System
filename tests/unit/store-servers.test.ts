import { describe, expect, it } from 'vitest';
import { shippedCatalog } from '../../src/ecosystem/store/catalog.js';
import type { ServerHit } from '../../src/ecosystem/store/contract.js';
import { onePerApp, searchServers, serverEntry } from '../../src/ecosystem/store/servers.js';

const official = { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } };
const weather = {
  name: 'io.github.example/weather',
  title: 'Weather',
  description: 'Weather data.',
  version: '1.2.0',
  repository: { url: 'https://github.com/example/weather' },
  packages: [
    {
      registryType: 'npm',
      identifier: '@example/weather',
      version: '1.2.0',
      transport: { type: 'stdio' },
      environmentVariables: [
        { name: 'WEATHER_KEY', isRequired: true, isSecret: true },
        { name: 'UNITS', default: 'c' },
      ],
    },
  ],
};
const docs = {
  name: 'com.example/docs',
  description: 'Docs search.',
  version: '2.0.0',
  remotes: [{ type: 'streamable-http', url: 'https://mcp.example.com/mcp' }],
};
const python = {
  name: 'io.github.example/py',
  version: '0.1.0',
  packages: [{ registryType: 'pypi', identifier: 'py-mcp', version: '0.1.0', transport: { type: 'stdio' } }],
};
// An npx option in place of a package name must never get through.
const sneaky = {
  name: 'io.github.example/sneaky',
  version: '1.0.0',
  packages: [
    {
      registryType: 'npm',
      identifier: '--registry=https://evil.example',
      version: '1.0.0',
      transport: { type: 'stdio' },
    },
  ],
};
const answers: Record<string, unknown> = {
  '/servers?search=wea&version=latest&limit=30': {
    servers: [
      { server: weather, _meta: official },
      { server: docs, _meta: official },
      { server: python, _meta: official },
      { server: sneaky, _meta: official },
      {
        server: { ...docs, name: 'com.example/old' },
        _meta: { 'io.modelcontextprotocol.registry/official': { status: 'deleted' } },
      },
    ],
  },
  '/servers/io.github.example%2Fweather/versions/latest': { server: weather, _meta: official },
};
const get = async (path: string): Promise<unknown> => answers[path];

describe('the public MCP list', () => {
  it('lists only active servers UAS can run: a web address, or an npm package with a pinned version', async () => {
    expect(await searchServers(' wea ', get)).toEqual([
      {
        id: 'io-github-example-weather',
        input: 'mcp:io.github.example/weather',
        name: 'Weather',
        description: 'Weather data.',
        from: 'npm @example/weather@1.2.0',
        keys: 1,
      },
      {
        id: 'com-example-docs',
        input: 'mcp:com.example/docs',
        name: 'docs',
        description: 'Docs search.',
        from: 'mcp.example.com',
        keys: 0,
      },
    ]);
  });

  it('asks nothing for fewer than 3 letters: the list refuses them', async () => {
    const never = async (): Promise<unknown> => {
      throw new Error('asked');
    };
    expect(await searchServers('we', never)).toEqual([]);
  });

  it('makes a card source of one server, with the keys the user must fill', async () => {
    expect(await serverEntry('io.github.example/weather', get)).toMatchObject({
      server: { command: 'npx', args: ['-y', '@example/weather@1.2.0'], env: { WEATHER_KEY: '<WEATHER_KEY>' } },
      entry: {
        id: 'io-github-example-weather',
        name: 'Weather',
        kinds: ['mcp'],
        homepage: 'https://github.com/example/weather',
      },
    });
    await expect(serverEntry('io.github.example/missing', get)).rejects.toThrow();
    await expect(serverEntry('not a name', get)).rejects.toThrow();
  });
});

describe('one card per app', () => {
  const hit = (name: string, title: string, from: string): ServerHit => ({
    id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    input: `mcp:${name}`,
    name: title,
    description: title,
    from,
    keys: 0,
  });
  // What the public list really gave for "paypal" (2026-12-24).
  const paypal = [
    hit('com.paypal.mcp/mcp', 'mcp', 'mcp.paypal.com'),
    hit('io.github.Fizzl13/paypal-guard', 'PayPal, guarded', 'npm fizzl-paypal-guard-mcp@0.3.0'),
    hit('io.github.codespar/mcp-paypal', 'mcp-paypal', 'npm @codespar/mcp-paypal@0.1.2'),
    hit('io.github.mrfentmen/paypal-mcp', 'paypal-mcp', 'npm @mrfentmen/paypal-mcp@1.1.0'),
    hit('io.github.paypal/paypal-mcp-server', 'paypal-mcp-server', 'npm @paypal/mcp@1.8.1'),
    hit('io.github.pipeworx-io/paypal', 'Paypal', 'gateway.pipeworx.io'),
  ];
  const empty = { ...shippedCatalog(), packs: [], entries: [] };

  it('shows no public card for an app the Store has: the PayPal card is the only one', () => {
    expect(onePerApp(paypal, shippedCatalog())).toEqual([]);
  });
  it("without a Store card: only the maker's own server, the web one before its npm package", () => {
    expect(onePerApp(paypal, empty).map((h) => h.input)).toEqual(['mcp:com.paypal.mcp/mcp']);
    expect(onePerApp([...paypal].reverse(), empty).map((h) => h.input)).toEqual(['mcp:com.paypal.mcp/mcp']);
  });
  it("hides copies of catalog servers and other publishers' servers named after the app, keeps other apps", () => {
    const hits = [
      hit('io.github.upstash/context7', 'Context7', 'mcp.context7.com'),
      hit('com.notion/mcp', 'mcp', 'mcp.notion.com'),
      hit('com.foreverworks/notion', 'Notion', 'npm @foreverworks/mcp-notion@0.1.4'),
      hit('io.github.awkoy/notion-mcp-server', 'notion-mcp-server', 'npm notion-mcp-server@3.6.4'),
      hit('app.notionscheduler/notionscheduler', 'NotionScheduler', 'notionscheduler.app'),
      hit('io.github.quietnotion/barevalue', 'Barevalue', 'barevalue.com'),
      hit('app.linear/linear', 'Linear', 'mcp.linear.app'),
      hit('io.github.codespar/mcp-linear', 'mcp-linear', 'npm @codespar/mcp-linear@0.2.2'),
    ];
    expect(onePerApp(hits, shippedCatalog()).map((h) => h.input)).toEqual([
      'mcp:app.notionscheduler/notionscheduler',
      'mcp:io.github.quietnotion/barevalue',
      'mcp:app.linear/linear',
    ]);
  });
  it('shows no public card for the other apps the Store has, Stripe for one', () => {
    const stripe = [
      hit('com.stripe/mcp', 'mcp', 'mcp.stripe.com'),
      hit('io.github.codespar/mcp-stripe', 'mcp-stripe', 'npm @codespar/mcp-stripe@0.2.2'),
      // "by <maker>" in a title does not make it the app's own server.
      hit('com.insightfulpipe/stripe', 'Stripe MCP by InsightfulPipe', 'stripe.insightfulmcp.com'),
      hit('io.usefulapi/stripe', 'Stripe MCP by usefulapi', 'stripe.usefulapi.io'),
      hit(
        'com.mcpstamp.www/stripe-processing-fee-optimizer',
        'McpStamp Stripe Processing Fee Optimizer MCP',
        'mcp-cluster-82.lipmichal.workers.dev'
      ),
      hit('io.github.supabase-community/supabase-mcp', 'Supabase', 'npm @supabase/mcp-server-supabase@0.5.0'),
    ];
    expect(onePerApp(stripe, shippedCatalog())).toEqual([]);
  });
  it('shows one card for an app that many makers serve: Gmail once, the other Gmail servers under it', () => {
    // What the public list really gave for "gmail" (2026-12-24).
    const gmail = [
      hit('ai.smithery/faithk7-gmail-mcp', 'faithk7-gmail-mcp', 'server.smithery.ai'),
      hit('ai.waystation/gmail', 'gmail', 'waystation.ai'),
      hit('co.civai.nova/gmail-agent', 'Gmail Agent by Nova (CIVAI)', 'nova.civai.co'),
      hit('com.mintmcp/gmail', 'gmail', 'gmail.mintmcp.com'),
      hit('io.github.A1-x-Tech/mcp-google-gmail', 'Gmail MCP', 'npm mcp-google-gmail@1.1.2'),
      hit('io.github.ArtyMcLabin/Gmail-MCP-Server', 'Gmail-MCP-Server', 'npm @artymclabin/gmail-mcp@1.2.4'),
      hit('io.github.Sahilhirapara/snagmail', 'snagmail', 'npm snagmail@0.1.3'),
      hit('io.github.gouravraghuwanshi/gmail', 'Gmail / IMAP Mail', 'npm gmail-imap-mcp@0.2.0'),
      hit('io.github.imkath/gmail-tidy-mcp', 'gmail-tidy-mcp', 'npm gmail-tidy-mcp@0.5.1'),
      hit('io.github.langmail/imap-mcp', 'IMAP MCP', 'npm imap-mcp@5.0.2'),
      hit('io.github.langmail/langmail-mcp', 'Langmail MCP: mail, calendar and contacts', 'mcp.langmail.me'),
    ];
    const shown = onePerApp(gmail, shippedCatalog());
    expect(shown.map((h) => [h.input, (h.others ?? []).map((o) => o.input)])).toEqual([
      [
        'mcp:ai.waystation/gmail',
        [
          'mcp:ai.smithery/faithk7-gmail-mcp',
          'mcp:co.civai.nova/gmail-agent',
          'mcp:com.mintmcp/gmail',
          'mcp:io.github.A1-x-Tech/mcp-google-gmail',
          'mcp:io.github.ArtyMcLabin/Gmail-MCP-Server',
          'mcp:io.github.gouravraghuwanshi/gmail',
          'mcp:io.github.imkath/gmail-tidy-mcp',
        ],
      ],
      ['mcp:io.github.Sahilhirapara/snagmail', []],
      ['mcp:io.github.langmail/imap-mcp', []],
      ['mcp:io.github.langmail/langmail-mcp', []],
    ]);
  });
  it('takes the first word of a name as the app: Telegram once, however each maker names it', () => {
    // From the public list for "telegram" (2026-12-24).
    const telegram = [
      hit('ai.awraiter/telegram', 'AwrAIter — Telegram channels', 'awraiter.ai'),
      hit('com.insightfulpipe/telegram', 'Telegram MCP by InsightfulPipe', 'telegram.insightfulmcp.com'),
      hit('com.jojapi/telegram', 'telegram', 'jojapi.com'),
      hit('com.teleminute/telegram-bots', 'TeleMinute', 'teleminute.com'),
      hit('dev.1social/telegram', 'Telegram by 1Social', '1social.dev'),
    ];
    const shown = onePerApp(telegram, shippedCatalog());
    expect(shown.map((h) => [h.input, (h.others ?? []).map((o) => o.input)])).toEqual([
      [
        'mcp:com.jojapi/telegram',
        [
          'mcp:ai.awraiter/telegram',
          'mcp:com.insightfulpipe/telegram',
          'mcp:com.teleminute/telegram-bots',
          'mcp:dev.1social/telegram',
        ],
      ],
    ]);
  });
  it("puts the app's own servers first: Zoom's own server leads the Zoom card", () => {
    // From the public list for "zoom" (2026-12-24).
    const zoom = [
      hit('io.github.Zoominfo/zoominfo-mcp', 'ZoomInfo', 'npm zoominfo-mcp@1.0.0'),
      hit('io.github.pipeworx-io/zoom', 'Zoom', 'gateway.pipeworx.io'),
      hit('io.github.zoom/zoom-admin', 'Zoom Admin MCP Server', 'mcp.zoom.us'),
      hit('io.github.zoom/zoom-phone', 'Zoom Phone MCP Server', 'mcp.zoom.us'),
      hit('io.usefulapi/agencyzoom', 'AgencyZoom MCP by usefulapi', 'agencyzoom.usefulapi.io'),
    ];
    const shown = onePerApp(zoom, shippedCatalog());
    expect(shown.map((h) => [h.input, (h.others ?? []).map((o) => o.input)])).toEqual([
      ['mcp:io.github.Zoominfo/zoominfo-mcp', []],
      ['mcp:io.github.zoom/zoom-admin', ['mcp:io.github.pipeworx-io/zoom', 'mcp:io.github.zoom/zoom-phone']],
      ['mcp:io.usefulapi/agencyzoom', []],
    ]);
  });
  it('keeps a word that names a kind of thing apart: each database is its own card', () => {
    const hits = [
      hit('com.globaldatabase/mcp', 'Global Database', 'mcp.globaldatabase.com'),
      hit('com.aifordatabase/aifordatabase', 'AI for Database', 'mcp.aifordatabase.com'),
      hit('com.thedealsdatabase/deals', 'The Deals Database', 'thedealsdatabase.com'),
      hit('ai.qcdatabase/mcp', 'QCDatabase.AI', 'mcp.qcdatabase.ai'),
    ];
    const shown = onePerApp(hits, shippedCatalog());
    expect(shown.map((h) => h.input)).toEqual(hits.map((h) => h.input));
    expect(shown.every((h) => h.others === undefined)).toBe(true);
  });
});

describe('the public MCP list validates the selected server', () => {
  it('rejects unrelated results, invalid ids, malformed values and unsupported servers', async () => {
    await expect(serverEntry(weather.name, async () => ({ server: docs, _meta: official }))).rejects.toThrow();
    const invalid = [
      { ...docs, name: '.../___' },
      { ...docs, remotes: [{ type: 'streamable-http', url: 'http://example.com' }] },
      { ...docs, remotes: [{ type: 'streamable-http', url: 'https://example.com/{user}' }] },
      { ...docs, remotes: [{ ...docs.remotes[0], headers: [{ name: 'Bad>key', isRequired: true }] }] },
      { ...weather, packages: [{ ...weather.packages[0], version: 'latest' }] },
      { ...weather, packages: [{ ...weather.packages[0], packageArguments: [{ isRequired: true }] }] },
    ];
    expect(
      await searchServers('test', async () => ({ servers: invalid.map((server) => ({ server, _meta: official })) }))
    ).toEqual([]);
  });
  it('turns required HTTP headers into safety card fields', async () => {
    const server = { ...docs, remotes: [{ ...docs.remotes[0], headers: [{ name: 'X-API-Key', isRequired: true }] }] };
    expect((await serverEntry(docs.name, async () => ({ server, _meta: official }))).server).toEqual({
      url: 'https://mcp.example.com/mcp',
      headers: { 'X-API-Key': '<X-API-Key>' },
    });
  });
});
