import { dependencyContext, parsePlan, type WorkflowNode, type WorkflowPlan } from './plan.ts';
import { parseOutput, type OutputContract } from './contracts.ts';
import { RevisionBook, type PlanRevision } from './revisions.ts';
export type RevisionHooks = { remainingAgents: () => number; approve: (proposal: PlanRevision, plannerId: string) => Promise<boolean>; applied: (proposal: PlanRevision) => Promise<void> };

import type { InputArtifact, InputBinding } from './inputs.ts';

export class BlockedNodeError extends Error {}
export class CancelledNodeError extends Error {}
export type NodeState = 'pending' | 'running' | 'completed' | 'failed' | 'blocked' | 'cancelled';
export type NodeResult = { id: string; state: NodeState; result?: string; error?: string };

/** A failed branch blocks descendants, not independent branches. Cancellation waits for active cleanup. */
export async function executeDag(
  input: WorkflowPlan,
  execute: (node: WorkflowNode, task: string, inputs: InputBinding[]) => Promise<string>,
  signal: AbortSignal,
  skipped: (id: string, state: 'failed' | 'blocked' | 'cancelled', reason: string) => void,
  revisions?: RevisionHooks,
  retainInput?: (node: WorkflowNode, result: string) => Promise<InputArtifact>,
): Promise<NodeResult[]> {
  let plan = parsePlan(input);
  const book = new RevisionBook(plan);
  let fatal: unknown;
  if (plan.maxRevisions && !revisions) throw new Error('Dynamic plans require an explicit revision approval handler.');
  const states = new Map<string, NodeResult>(plan.nodes.map(node => [node.id, { id: node.id, state: 'pending' }]));
  const outputs = new Map<string, string>();
  const artifacts = new Map<string, InputArtifact>();
  let contracts = new Map<string, OutputContract>(plan.nodes.filter(node => node.outputContract).map(node => [node.id, node.outputContract!]));
  const running = new Map<string, Promise<void>>();
  let writing = false;
  while ([...states.values()].some(node => node.state === 'pending') || running.size) {
    if (fatal) throw fatal;
    let advanced = false;
    for (const node of plan.nodes) {
      const current = states.get(node.id)!;
      if (current.state !== 'pending') continue;
      if (signal.aborted) {
        current.state = 'cancelled';
        current.error = signal.reason instanceof Error ? `${signal.reason.message} Node not launched.` : 'Workflow cancelled before node launch.';
        skipped(node.id, 'cancelled', current.error);
        advanced = true;
        continue;
      }
      const blockers = node.dependsOn.filter(id => ['failed', 'blocked', 'cancelled'].includes(states.get(id)!.state));
      if (blockers.length) {
        current.state = 'blocked';
        current.error = `Blocked by dependencies: ${blockers.join(', ')}.`;
        skipped(node.id, 'blocked', current.error);
        advanced = true;
        continue;
      }
      if (writing || ((node.mode === 'write' || node.mode === 'plan') && running.size > 0) || running.size >= plan.concurrency || !node.dependsOn.every(id => states.get(id)!.state === 'completed')) continue;
      if (node.mode === 'write' || node.mode === 'plan') writing = true;
      current.state = 'running';
      advanced = true;
      const promise = Promise.resolve().then(async () => {
        signal.throwIfAborted();
        let context: ReturnType<typeof dependencyContext>;
        try { context = dependencyContext(node, outputs, contracts, artifacts); }
        catch (error) { throw new BlockedNodeError(String(error)); }
        const result = await execute(node, context.task, context.inputs);
        if (node.outputContract) parseOutput(result, node.outputContract);
        signal.throwIfAborted();
        if (retainInput) artifacts.set(node.id, await retainInput(node, result));
        current.result = result;
        current.state = 'completed';
        outputs.set(node.id, result);
        if (node.mode === 'plan') {
          try {
            const proposal = book.propose(result, [...states.values()], revisions!.remainingAgents());
            if (!await revisions!.approve(proposal, node.id)) throw new CancelledNodeError('User declined plan revision; no new stages admitted.');
            signal.throwIfAborted(); book.accept(proposal);
            try { await revisions!.applied(proposal); } catch (error) { fatal = error; throw error; }
            plan = proposal.plan;
            for (const next of plan.nodes) if (proposal.invalidated.includes(next.id) || !states.has(next.id)) { states.set(next.id, { id: next.id, state: 'pending' }); outputs.delete(next.id); artifacts.delete(next.id); }
            contracts = new Map(plan.nodes.filter(item => item.outputContract).map(item => [item.id, item.outputContract!]));
          } catch (error) { book.discard(); outputs.delete(node.id); artifacts.delete(node.id); throw error; }
        }
      }).catch(error => {
        current.error = (error instanceof Error ? error.message : String(error)).slice(0, 8_000);
        current.state = signal.aborted || error instanceof CancelledNodeError ? 'cancelled' : error instanceof BlockedNodeError ? 'blocked' : 'failed';
        skipped(node.id, current.state, current.error);
      }).finally(() => { running.delete(node.id); if (node.mode === 'write' || node.mode === 'plan') writing = false; });
      running.set(node.id, promise);
    }
    if (running.size) await Promise.race(running.values());
    else if (!advanced) throw new Error('Workflow scheduler stalled.');
  }
  if (fatal) throw fatal;
  return plan.nodes.map(node => states.get(node.id)!);
}
