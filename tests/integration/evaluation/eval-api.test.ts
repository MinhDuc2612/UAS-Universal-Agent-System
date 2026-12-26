/** EV-001 over the API: an admin starts an eval run; anyone who may read sees the results. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UasApiServer } from '../../../src/interop/api/server.js';
import { createRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { requiredPermission } from '../../../src/security/identity.js';
import { mockProvider, textResponse, toolCallResponse } from '../../unit/runtime/mock-provider.js';

describe('EV-001: eval API', () => {
  it('only admins start runs; reads are read', () => {
    expect(requiredPermission('POST', '/api/v1/eval/runs')).toBe('admin');
    expect(requiredPermission('GET', '/api/v1/eval/runs')).toBe('read');
    expect(requiredPermission('GET', '/api/v1/eval/runs/abc')).toBe('read');
  });

  it('starts a run, then serves it when done', async () => {
    const root = mkdtempSync(join(tmpdir(), 'uas-eval-api-'));
    mkdirSync(join(root, 'evals'));
    writeFileSync(
      join(root, 'evals', 'answer.json'),
      JSON.stringify({
        task: 'Write 42 to answer.txt.',
        graders: [
          { type: 'command', run: 'grep -q 42 answer.txt' },
          { type: 'judge', rubric: 'r' },
        ],
      })
    );
    const runtime = createRuntime({
      provider: mockProvider({
        responses: [
          toolCallResponse('t1', 'write', { path: 'answer.txt', content: '42' }),
          textResponse('done'),
          textResponse('PASS'),
        ],
      }),
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'mem'),
    });
    const server = new UasApiServer({ runtime, apiKey: 'bootstrap-key-123' });
    const base = server.baseUrl(await server.listen());
    const call = (method: string, path: string, body?: unknown) =>
      fetch(`${base}${path}`, {
        method,
        headers: { authorization: 'Bearer bootstrap-key-123', 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    try {
      expect((await call('POST', '/api/v1/eval/runs', {})).status).toBe(400);
      expect((await call('POST', '/api/v1/eval/runs', { model: 'm', scenarios: ['gone'] })).status).toBe(400);
      const same = await call('POST', '/api/v1/eval/runs', { model: 'm', judge: 'm' });
      expect(same.status).toBe(400);
      expect(((await same.json()) as { error: string }).error).toMatch(/different model/);

      const started = await call('POST', '/api/v1/eval/runs', { model: 'm', judge: 'j', scenarios: ['answer'] });
      expect(started.status).toBe(202);
      const { id } = (await started.json()) as { id: string };
      let run: { status: string; passed: number; total: number } | undefined;
      for (let i = 0; i < 100 && run?.status !== 'done'; i++) {
        await new Promise((r) => setTimeout(r, 20));
        run = ((await (await call('GET', `/api/v1/eval/runs/${id}`)).json()) as { run: typeof run }).run;
      }
      expect(run).toMatchObject({ status: 'done', passed: 1, total: 1 });
      const list = (await (await call('GET', '/api/v1/eval/runs')).json()) as { runs: { id: string }[] };
      expect(list.runs.map((r) => r.id)).toEqual([id]);
      expect((await call('GET', '/api/v1/eval/runs/nope')).status).toBe(404);
    } finally {
      await server.close();
      runtime.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
