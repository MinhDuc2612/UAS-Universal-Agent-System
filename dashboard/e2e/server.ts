/**
 * E2E test server: the real UAS API server + the built dashboard, with a
 * scripted model (no network, no key) that asks once to write package.json
 * so the approval gate shows up. Playwright runs it as `globalSetup` (it
 * compiles TypeScript itself, so no tsx download is needed).
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig, updateGlobalConfig } from '../../src/infrastructure/config/index.js';
import type { ChatRequest, ChatResponse, StreamEvent } from '../../src/intelligence/providers/interface.js';
import { ModelRouter } from '../../src/intelligence/providers/router.js';
import { ApprovalQueue } from '../../src/interop/api/approvals.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { SubscriptionSessions } from '../../src/interop/api/subscriptions.js';
import { createRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';
import { PNG } from '../../tests/fixtures/fake-comfy.js';

export const E2E_ROOT = join(tmpdir(), 'uas-dashboard-e2e');
export const E2E_KEY = 'e2e-key';
export const E2E_PORT = 4799;

export default async function startE2EServer(): Promise<() => Promise<void>> {
  return launchFixture(E2E_ROOT, E2E_PORT, true);
}
export async function launchFixture(
  E2E_ROOT: string,
  E2E_PORT: number,
  complete: boolean
): Promise<() => Promise<void>> {
  rmSync(E2E_ROOT, { recursive: true, force: true });
  mkdirSync(E2E_ROOT, { recursive: true });

  const extras = createServer((req, res) => {
    if (req.url === '/oauth/device') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          device_code: 'dc',
          user_code: 'E2E-CODE',
          verification_uri: 'http://127.0.0.1:4799/activate',
          interval: 0,
        })
      );
      return;
    }
    if (req.url === '/oauth/token') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'e2e-token' }));
      }, 500);
      return;
    }
    if (req.url === '/oauth/revoke') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    if (req.url === '/api/pull') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end('{"status":"downloading","completed":100,"total":100}\n{"status":"success"}\n');
      return;
    }
    if (req.url === '/api/tags' || req.url === '/api/ps') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => extras.listen(0, '127.0.0.1', resolve));
  const extrasUrl = `http://127.0.0.1:${(extras.address() as AddressInfo).port}`;

  const usage = { inputTokens: 10, outputTokens: 5 };
  const approvals = new ApprovalQueue();
  // Tasks from outside a chat: they stream too, and get the answers of `chat`.
  const BACKGROUND = /^(task [AB]$|edit package\.json$|Say hello|You tune the settings of UAS)/;
  const taskOf = (request: ChatRequest): string =>
    request.messages
      .filter((m) => m.role === 'user')
      .flatMap((m) => m.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])))
      .at(-1) ?? '';
  const scriptedProvider = new ModelRouter({ defaultModel: 'mock', rules: [{ match: /^/, provider: 'mock' }] });
  scriptedProvider.register({
    id: 'mock',
    name: 'Mock',
    // A task that names package.json asks once to write it (the approval gate test);
    // every other task answers `done: <task>`, so specs do not depend on run order.
    async chat(request: ChatRequest): Promise<ChatResponse> {
      const task = taskOf(request);
      // It makes a picture only of a gallery, so a test can have both kinds of model.
      if (request.picture !== undefined && task.includes('gallery')) {
        const shown = process.env['UAS_PICTURE'];
        const url = `data:image/png;base64,${(shown !== undefined ? readFileSync(shown) : PNG).toString('base64')}`;
        return { model: 'mock', content: [{ type: 'image', url, mimeType: 'image/png' }], stopReason: 'end', usage };
      }
      const answered = request.messages.some((m) => m.content.some((b) => b.type === 'toolResult'));
      // Harness² (EV-003) asks for settings changes as JSON: suggest one model the evals then test.
      if (task.startsWith('You tune the settings of UAS')) {
        const change = { reason: 'mock-e2e answers as well', changes: [{ setting: 'defaultModel', to: 'mock-e2e' }] };
        return { model: 'mock', content: [{ type: 'text', text: JSON.stringify(change) }], stopReason: 'end', usage };
      }
      return task.includes('package.json') && !answered
        ? {
            model: 'mock',
            content: [{ type: 'toolCall', id: 'c1', name: 'write', input: { path: 'package.json', content: '{}' } }],
            stopReason: 'toolCall',
            usage,
          }
        : { model: 'mock', content: [{ type: 'text', text: `done: ${task}` }], stopReason: 'end', usage };
    },
    // Chats stream. "slow" takes a while, "edit <file>" writes that file.
    async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
      if (BACKGROUND.test(taskOf(request))) {
        yield { type: 'done', response: await this.chat(request) };
        return;
      }
      const last = request.messages.at(-1)!;
      const text = last.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      const file = last.role === 'user' ? /^edit (\S+)$/m.exec(text)?.[1] : undefined;
      if (file !== undefined) {
        const call = {
          type: 'toolCall' as const,
          id: `e${request.messages.length}`,
          name: 'write',
          input: { path: file, content: 'new text\n' },
        };
        yield { type: 'done', response: { model: request.model, content: [call], stopReason: 'toolCall', usage } };
        return;
      }
      const answer = last.role === 'tool' ? 'The file is written.' : `Echo from ${request.model}: ${text}`;
      for (const word of answer.match(/\S+\s*/g) ?? []) {
        yield { type: 'textDelta', text: word };
        await new Promise((done) => setTimeout(done, text.includes('slow') ? 250 : 5));
      }
      yield {
        type: 'done',
        response: { model: request.model, content: [{ type: 'text', text: answer }], stopReason: 'end', usage },
      };
    },
    // One model, so the Models page has a row (CC-023).
    async listModels() {
      const capabilities = { toolCalling: true, streaming: false, multimodal: false, structuredOutput: false };
      return [{ id: 'mock-e2e', name: 'Mock', capabilities, maxContextTokens: 32768 }];
    },
  });
  updateGlobalConfig(join(E2E_ROOT, 'global'), {
    providers: { ollama: { baseUrl: extrasUrl } },
    subscriptions: {
      testplan: {
        name: 'E2E plan',
        baseUrl: 'https://llm.example/v1',
        method: 'device-code',
        clientId: 'e2e-client',
        tokenUrl: `${extrasUrl}/oauth/token`,
        deviceUrl: `${extrasUrl}/oauth/device`,
        revokeUrl: `${extrasUrl}/oauth/revoke`,
        terms: 'allowed',
      },
    },
  });
  if (complete) writeFileSync(join(E2E_ROOT, 'global', 'setup.json'), '{}');
  // One eval scenario the scripted model passes, for the Harness² test runs (EV-003).
  mkdirSync(join(E2E_ROOT, 'evals'), { recursive: true });
  writeFileSync(
    join(E2E_ROOT, 'evals', 'hello.json'),
    JSON.stringify({ description: 'Says hello.', task: 'Say hello.', graders: [{ type: 'regex', pattern: '^done:' }] })
  );
  const runtime = createRuntime({
    provider: scriptedProvider,
    cwd: E2E_ROOT,
    config: {
      ...loadConfig({ cwd: E2E_ROOT, env: {}, globalDir: join(E2E_ROOT, 'global') }),
      homeDir: join(E2E_ROOT, 'home'),
    },
    storage: createStorage({ backend: 'memory' }),
    memoryRoot: join(E2E_ROOT, 'memory'),
    approver: approvals.approver,
  });

  const server = new UasApiServer({
    runtime,
    port: E2E_PORT,
    apiKey: E2E_KEY,
    phoneAt: { address: () => '127.0.0.1', port: E2E_PORT + 3 },
    // The bridge of the relay stays hermetic: a port where no relay listens.
    relayAt: { url: () => `http://127.0.0.1:${E2E_PORT + 4}`, delays: { hot: 60_000, idle: 60_000, hotMs: 60_000 } },
    approvals,
    subscriptionSessions: new SubscriptionSessions(
      new MemoryTokenStore(),
      undefined,
      undefined,
      join(E2E_ROOT, 'global', '.env')
    ),
    // Routing saves go here, never to the real ~/.uas.
    configDir: join(E2E_ROOT, 'global'),
    // Harness² tests a new config on the scripted model too, never on a real provider.
    harnessRuntime: (config, storage) =>
      createRuntime({
        provider: scriptedProvider,
        cwd: E2E_ROOT,
        config,
        storage,
        memoryRoot: join(E2E_ROOT, 'memory'),
      }),
    // The computer of the test may have little free memory. The fake ComfyUI needs none.
    freeBytes: () => Promise.resolve(20e9),
    staticDir: resolve(import.meta.dirname, '..', 'dist'),
  });
  await server.listen();
  return async () => {
    await server.close();
    runtime.close();
    await new Promise<void>((resolve) => void extras.close(() => resolve()));
  };
}
