import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { McpClient } from '../../src/interop/mcp/client.js';
import { InMemoryTransportPair, type JsonRpcMessage } from '../../src/interop/mcp/protocol.js';
import { connectMcp, createHttpTransport, mcpTool } from '../../src/interop/mcp/servers.js';
import type { FetchFn } from '../../src/intelligence/providers/http.js';

/** A server that answers with what `reply` gives; undefined = no answer at all. */
function fake(reply: (method: string, params: Record<string, unknown>) => unknown): {
  client: McpClient;
  seen: string[];
} {
  const { a, b } = new InMemoryTransportPair();
  const seen: string[] = [];
  b.onMessage((m) => {
    if (!('method' in m)) return;
    seen.push(m.method);
    if (!('id' in m)) return;
    const result = m.method === 'initialize' ? {} : reply(m.method, (m.params ?? {}) as Record<string, unknown>);
    if (result !== undefined) void b.send({ jsonrpc: '2.0', id: m.id, result });
  });
  return { client: new McpClient(a), seen };
}
const soon = <T>(work: Promise<T>): Promise<T | 'hangs'> =>
  Promise.race([work, new Promise<'hangs'>((r) => setTimeout(() => r('hangs'), 1_500))]);
const tool = { name: 't', description: '', inputSchema: {} };

it('reads every page of the tool list', async () => {
  const { client } = fake((_, p) =>
    p['cursor'] === 'two' ? { tools: [{ name: 'b' }] } : { tools: [{ name: 'a' }], nextCursor: 'two' }
  );
  expect((await client.listTools()).map((t) => t.name)).toEqual(['a', 'b']);
});

it('says what a result holds when it is not text', async () => {
  const image = fake(() => ({ content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }] }));
  expect((await image.client.callTool('t')).output).toContain('image/png');
  const file = fake(() => ({ content: [{ type: 'resource', resource: { uri: 'file:///a', text: 'inside' } }] }));
  expect((await file.client.callTool('t')).output).toContain('inside');
  const data = fake(() => ({ structuredContent: { n: 41 } }));
  expect(await data.client.callTool('t')).toMatchObject({ ok: true, output: expect.stringContaining('41') });
});

it('Stop ends a call that the server does not answer, and tells the server', async () => {
  const { client, seen } = fake(() => undefined);
  const abort = new AbortController();
  const call = mcpTool('s', tool, client).execute({}, { signal: abort.signal } as never);
  setTimeout(() => abort.abort(), 20);
  expect(await soon(call)).toMatchObject({ ok: false });
  expect(seen).toContain('notifications/cancelled');
});

it('a call after the server died fails at once', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'uas-mcp-')), 'server.mjs');
  writeFileSync(
    path,
    `import { createInterface } from 'node:readline';
     createInterface({ input: process.stdin }).on('line', (l) => {
       const m = JSON.parse(l);
       if (m.id === undefined) return;
       if (m.method === 'tools/call') process.exit(1);
       console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 't', inputSchema: {} }] } }));
     });`
  );
  const server = await connectMcp({ name: 's', command: process.execPath, args: [path], env: [] }, tmpdir());
  expect(await soon(server!.client.callTool('t'))).toMatchObject({ ok: false });
  expect(await soon(server!.client.callTool('t'))).toMatchObject({ ok: false });
});

const loose: unknown[] = [];
const note = (reason: unknown): void => void loose.push(reason);
afterEach(() => void process.off('unhandledRejection', note));

it('a web server that breaks does not crash UAS or leave a call waiting', async () => {
  process.on('unhandledRejection', note);
  const fetch = async (_: string, init?: { body?: string }) => {
    const m = JSON.parse(init!.body!) as JsonRpcMessage & { method: string; id?: number };
    if (m.method === 'notifications/initialized') throw new Error('network is gone');
    if (m.method === 'tools/call') return new Response('', { status: 200 });
    return Response.json({ jsonrpc: '2.0', id: m.id, result: { tools: [] } });
  };
  const client = new McpClient(createHttpTransport('http://x', {}, fetch as unknown as FetchFn));
  await client.listTools();
  expect(await soon(client.callTool('t'))).toMatchObject({ ok: false });
  await new Promise((r) => setTimeout(r, 20));
  expect(loose).toEqual([]);
});
