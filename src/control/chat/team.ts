/**
 * UAS — Agents that work at once for one chat (Phase 7g, Part 7). Each is a
 * chat of its own. One that changes files has its own copy of the project. The
 * teams are small scripts for the same workflow runner that runs ECC workflows.
 */
import { runWorkflow } from '../../ecosystem/workflow-runner.js';
import type { AgentPlan, AgentPreset, FileChange } from './contract.js';
import { ChatError } from './error.js';

export const MAX_AGENTS = 5;
export const PRESETS: readonly AgentPreset[] = ['tries', 'plan-code-review', 'angles', 'custom'];

export interface AgentSpec {
  readonly role: string;
  readonly model?: string | undefined;
  readonly mode: string;
  /** Works in a copy of the project: its own, or the one of another role. */
  readonly copy?: 'own' | { readonly of: string } | undefined;
  /** What it must do besides the task. */
  readonly brief: string;
}

/** What an agent leaves for the next one. */
export interface AgentReply {
  readonly role: string;
  readonly text: string;
  readonly changes: readonly FileChange[];
  /** Whether the project's checks passed after its last step; absent when none ran. */
  readonly checks?: boolean;
}

const BRIEFS: Readonly<Record<string, string>> = {
  planner: 'You are the planner. Look at the project and write a short, numbered plan for this task. Change nothing.',
  coder: 'You are the coder. Do this task completely, and test it. Then say in a few lines what you changed.',
  reviewer:
    'You are the reviewer. Another agent did this task. Look for mistakes and for what is missing. Change nothing.',
  judge:
    'You are the judge. Several agents did the same task, each in its own copy. Say which try is the best and why, in at most 5 lines. Check results are proof: a try whose checks passed beats one whose checks failed, whatever it says about itself. Without check results, say that you judge by reading only.',
  bugs: 'Review this project or change for real bugs only. Name the file and line, and how it fails. Change nothing.',
  security:
    'Review this project or change for security problems only. Name the file and line, and the risk. Change nothing.',
  simple:
    'Review this project or change for what is more complex than it needs to be. Name the file and line. Change nothing.',
};
const TRY =
  'You are one of several agents that do the same task alone, each in its own copy. Do it completely, and test it. Then say in a few lines what you changed.';

/** `agent(prompt, { label })` runs one agent and gives its reply, or null when it stopped early. */
const SCRIPTS: Readonly<Record<AgentPreset, string>> = {
  tries: `
    const tries = (await parallel(args.roles.filter((r) => r !== 'judge').map((r) => () => agent(args.task, { label: r })))).filter(Boolean);
    if (args.roles.includes('judge') && tries.length > 1) await agent(args.task + '\\n\\n' + tries.map(args.show).join('\\n\\n'), { label: 'judge' });
  `,
  // Each step starts only when the one before it worked.
  'plan-code-review': `
    const plan = await agent(args.task, { label: 'planner' });
    if (plan === null) return;
    const code = await agent(args.task + '\\n\\nThe plan:\\n' + plan.text, { label: 'coder' });
    if (code === null) return;
    await agent(args.task + '\\n\\n' + args.show(code), { label: 'reviewer' });
  `,
  angles: `await parallel(args.roles.map((r) => () => agent(args.task, { label: r })));`,
  custom: `await parallel(args.roles.map((r) => () => agent(args.task, { label: r })));`,
};

/** Who works, from what the user chose. `mode` is for agents that change files. */
export function specsOf(plan: AgentPlan, count: number, mode: string): AgentSpec[] {
  const model = plan.model;
  const reads = (role: string): AgentSpec => ({ role, model, mode: 'plan', brief: BRIEFS[role]! });
  switch (plan.preset ?? 'tries') {
    case 'plan-code-review':
      return [
        reads('planner'),
        { role: 'coder', model, mode, copy: 'own', brief: BRIEFS['coder']! },
        { ...reads('reviewer'), copy: { of: 'coder' } },
      ];
    case 'angles':
      return ['bugs', 'security', 'simple'].map(reads);
    case 'custom': {
      const agents = plan.agents ?? [];
      if (agents.length < 1 || agents.length > MAX_AGENTS) throw new ChatError('input', 'msg.agentCount');
      const names = new Set<string>();
      return agents.map((a, i) => {
        const words = a.role.replace(/\s+/g, ' ').trim().slice(0, 40) || `try-${i + 1}`;
        const role = names.has(words) ? `${words} (${i + 1})` : words;
        names.add(role);
        const own = a.mode ?? mode;
        return {
          role,
          model: a.model ?? model,
          mode: own,
          copy: own === 'plan' ? undefined : 'own',
          brief: `Your role in this task: ${words}. Do your part completely, then say in a few lines what you did.`,
        };
      });
    }
    default: {
      if (!Number.isInteger(count) || count < 1 || count > MAX_AGENTS) throw new ChatError('input', 'msg.agentCount');
      const tries = Array.from({ length: count }, (_, i): AgentSpec => ({
        role: `try-${i + 1}`,
        model,
        mode,
        copy: 'own',
        brief: TRY,
      }));
      return count > 1 ? [...tries, reads('judge')] : tries;
    }
  }
}

const DIFF_MAX = 20_000;
/** The work of one agent, as the next one reads it. */
export function showReply(reply: AgentReply): string {
  const diff = reply.changes.map((c) => `--- ${c.path}\n${c.diff}`).join('\n');
  const cut = diff.length > DIFF_MAX ? `${diff.slice(0, DIFF_MAX)}\n… (cut)` : diff;
  const checks = reply.checks === undefined ? 'none ran' : reply.checks ? 'passed' : 'FAILED';
  return `## Work of ${reply.role}\n\nThe project's checks: ${checks}\n\n${reply.text}\n\nChanges:\n\n${cut === '' ? '(none)' : cut}`;
}

/** Run the team to its end. `run` starts one agent and waits for it. */
export async function runTeam(
  plan: AgentPlan,
  specs: readonly AgentSpec[],
  run: (role: string, text: string) => Promise<AgentReply | null>
): Promise<void> {
  const args = { task: plan.task, roles: specs.map((s) => s.role), show: showReply };
  await runWorkflow(SCRIPTS[plan.preset ?? 'tries'], args, {
    concurrency: MAX_AGENTS,
    agent: (text, { label = '' }) => {
      const spec = specs.find((s) => s.role === label);
      return spec === undefined ? Promise.resolve(null) : run(label, `${spec.brief}\n\n${text}`);
    },
  });
}
