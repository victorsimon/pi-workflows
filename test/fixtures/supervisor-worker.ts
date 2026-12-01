// Test-only worker: real process/IPC/executor, simulated model transport. Never provider calls.
import { fileURLToPath } from 'node:url';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { serveSupervisor } from '../../src/supervisor-worker.ts';
import { runAgent } from '../../src/agent.ts';
import { withInputDelivery } from './input-delivery.ts';

const models = [{ provider: 'test', id: 'selected-model', reasoning: true }, { provider: 'test', id: 'alternative', reasoning: true }, { provider: 'smoke', id: 'fake', reasoning: true }];
await serveSupervisor({
  leaseMs: 2500,
  registry: { getAvailable: () => models, find: (provider: string, id: string) => models.find(model => model.provider === provider && model.id === id) } as unknown as ExtensionToolContext['modelRegistry'],
  delegate: withInputDelivery(async options => {
    if (options.provider === 'smoke' || options.task.includes('slow')) {
      options.onEvent?.({ type: 'configured', provider: options.provider, model: options.model, effort: options.effort! });
      options.onEvent?.({ type: 'started' });
      await new Promise<void>((resolve, reject) => {
        const aborted = () => { clearTimeout(timer); reject(options.signal!.reason); };
        const timer = setTimeout(() => { options.signal?.removeEventListener('abort', aborted); resolve(); }, options.provider === 'smoke' ? 15000 : options.task.includes('long') ? 4000 : 1000);
        options.signal?.addEventListener('abort', aborted, { once: true }); if (options.signal?.aborted) aborted();
      });
    }
    if (options.task.startsWith('DAG REVISION PROPOSAL MODE')) {
      const extra = { reasoning: { level: 'low', reason: 'One bounded finding.' }, id: 'extra', title: 'Extra', task: 'case:success extra', expectedResult: 'Text.', dependsOn: [options.task.includes('Second revision task') ? 'planner2' : 'planner'] };
      const next = options.task.includes('Two revision task') ? { reasoning: { level: 'low', reason: 'Bounded test revision.' }, id: 'planner2', title: 'Second planner', task: 'Second revision task', expectedResult: 'Revision JSON.', dependsOn: ['planner'], mode: 'plan' } : extra;
      return { text: JSON.stringify({ addNodes: [next], replaceNodes: [{ reasoning: { level: 'low', reason: 'Summarize the bounded finding.' }, id: 'final', title: 'Final', task: 'case:success final', expectedResult: 'Text.', dependsOn: [next.id] }] }), tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0.001 };
    }
    if (options.task.startsWith('WRITER PROPOSAL MODE')) return { text: JSON.stringify({ changes: [{ path: options.task.includes('["other.txt"]') ? 'other.txt' : 'file.txt', content: 'new\n' }] }), tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0.001 };
    if (options.task.startsWith('INDEPENDENT REVIEW')) {
      const evidence = JSON.parse(options.task.split('Required evidence: ')[1]!.split('\n')[0]!);
      return { text: JSON.stringify({ verdict: 'pass', evidenceRefs: evidence.map((item: any) => item.ref), findings: [] }), tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0.001 };
    }
    if (options.provider === 'smoke') return { text: 'BACKGROUND_RESULT', tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0.001 };
    return runAgent({ ...options, cliPath: fileURLToPath(new URL('./pi-rpc.mjs', import.meta.url)) });
  }),
});
