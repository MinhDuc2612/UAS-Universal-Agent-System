import { say } from '../../src/control/messages/index.js';
import { describe, expect, it } from 'vitest';
import type { InheritedContent } from '../../src/ecosystem/inherited.js';
import type { ToolContext } from '../../src/runtime/tool-executor.js';
import { agentIndex, agentTool, bestSkill, fit, skillIndex } from '../../src/runtime/chat-run.js';

const skill = (name: string, description: string) => ({ id: `pack/skill/${name}`, source: 'pack', name, description });
const content = (...skills: ReturnType<typeof skill>[]) =>
  ({ list: (kind: string) => (kind === 'skill' ? skills : []) }) as unknown as InheritedContent;

describe('skills that fit the task', () => {
  const tdd = skill('test-driven-development', 'Write the failing test first, then the code');
  const pdf = skill('pdf-forms', 'Fill and read PDF forms');

  it('scores the words of the task, in the name twice', () => {
    expect(fit(tdd, 'add tests for the parser')).toBe(2); // "test" in the name
    expect(fit(pdf, 'add tests for the parser')).toBe(0);
  });

  it('puts the best fit first in the list', () => {
    const list = skillIndex(content(pdf, tdd), [], 'write tests first');
    expect(list.indexOf('test-driven')).toBeLessThan(list.indexOf('pdf-forms'));
  });

  it('loads one only when it clearly fits', () => {
    expect(bestSkill(content(pdf, tdd), 'Write failing tests first for the parser code')?.name).toBe(
      'test-driven-development'
    );
    expect(bestSkill(content(pdf, tdd), 'rename this variable')).toBeUndefined();
    expect(bestSkill(content(pdf, skill('forms-pdf', 'Fill and read forms')), 'Fill forms now')).toBeUndefined();
  });
});

describe('agents that take a part of the task', () => {
  const reviewer = {
    id: 'ecc/agent/code-reviewer',
    source: 'ecc',
    name: 'code-reviewer',
    description: 'Reviews code for bugs',
  };
  const agents = {
    list: (kind: string) => (kind === 'agent' ? [reviewer] : []),
    has: (kind: string, name: string) => kind === 'agent' && name === 'ecc:code-reviewer',
    find: () => reviewer,
  } as unknown as InheritedContent;

  it('lists the agents, the best fit first', () => {
    expect(agentIndex(agents, 'review my code')).toContain('- ecc:code-reviewer: Reviews code for bugs');
    expect(agentIndex(content(), 'x')).toBe('');
  });

  it('runs the agent, gives its answer, and marks it used', async () => {
    const runs: [string, string][] = [];
    const used: string[] = [];
    const tool = agentTool(
      agents,
      async (agent, task) => {
        runs.push([agent, task]);
        return 'Line 3 divides by zero.';
      },
      (id) => used.push(id)
    );
    const ok = await tool.execute({ name: 'ecc:code-reviewer', task: 'Look at a.ts' }, {} as ToolContext);
    expect(ok).toMatchObject({ ok: true, output: 'Line 3 divides by zero.' });
    expect(runs).toEqual([['ecc:code-reviewer', 'Look at a.ts']]);
    expect(used).toEqual(['ecc/agent/code-reviewer']);
    const unknown = await tool.execute({ name: 'nope', task: 'x' }, {} as ToolContext);
    expect(unknown).toMatchObject({ ok: false, error: say('msg.unknownHelper', { name: 'nope' }) });
    expect(say('msg.helperStopped', { reason: 'timeout' })).toContain('timeout');
  });
});
