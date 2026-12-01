import { Type } from 'typebox';
import { Compile } from 'typebox/compile';
import { WorkflowNodeSchema, parsePlan, type WorkflowPlan } from './plan.ts';
import { digest } from './evidence.ts';
import type { NodeResult } from './dag.ts';

const patch = Compile(Type.Object({ addNodes: Type.Array(WorkflowNodeSchema, { maxItems: 16 }), replaceNodes: Type.Array(WorkflowNodeSchema, { maxItems: 16 }) }, { additionalProperties: false }));
export type RevisionApproval = { kind: 'revision'; runId: string; revision: PlanRevision; artifactPath: string; artifactRef: string };
export type PlanRevision = { version: number; parentHash: string; hash: string; plan: WorkflowPlan; changed: string[]; invalidated: string[]; retained: string[]; remainingAgents: number };
const fingerprint = (value: Omit<PlanRevision, 'hash'>) => digest(JSON.stringify(value));

/** Append-only versions; proposal data cannot alter the approved execution envelope. */
export class RevisionBook {
  readonly versions: PlanRevision[];
  private pending?: string;
  private attempts = 0;
  constructor(plan: WorkflowPlan) {
    const initial = { version: 1, parentHash: '', plan: parsePlan(plan), changed: [] as string[], invalidated: [] as string[], retained: [] as string[], remainingAgents: plan.limits!.maxAgents! };
    this.versions = [{ ...initial, hash: fingerprint(initial) }];
  }
  propose(text: string, states: readonly NodeResult[], remainingAgents: number): PlanRevision {
    if (this.pending) throw new Error('Another revision is already pending.');
    const current = this.versions.at(-1)!;
    if (this.attempts >= (current.plan.maxRevisions ?? 0)) throw new Error('Approved correction/revision cycle limit reached.');
    this.attempts++;
    const value = JSON.parse(text);
    if (!patch.Check(value)) throw new Error('Planner requires exact JSON {addNodes:[],replaceNodes:[]}.');
    const add = value.addNodes, replace = value.replaceNodes;
    const byId = new Map(current.plan.nodes.map(node => [node.id, node]));
    if (new Set([...add, ...replace].map(node => node.id)).size !== add.length + replace.length) throw new Error('Duplicate revision node IDs.');
    for (const node of add) if (byId.has(node.id) || !['read', 'plan'].includes(node.mode ?? 'read')) throw new Error('New stages must be unique read/planning nodes; no new writer/reviewer permissions.');
    for (const node of replace) {
      const old = byId.get(node.id);
      if (!old || (node.mode ?? 'read') !== (old.mode ?? 'read') || JSON.stringify(node.writePaths) !== JSON.stringify(old.writePaths)) throw new Error('Revision cannot change roles or write scope.');
    }
    const plan = parsePlan({ ...current.plan, nodes: current.plan.nodes.map(node => replace.find(item => item.id === node.id) ?? node).concat(add) });
    const changed = plan.nodes.filter(node => !byId.has(node.id) || JSON.stringify(node) !== JSON.stringify(byId.get(node.id))).map(node => node.id);
    if (!changed.length) throw new Error('Empty revision; no correction cycle will be started.');
    const affected = new Set(changed);
    let size = -1;
    while (size !== affected.size) {
      size = affected.size;
      for (const node of [...current.plan.nodes, ...plan.nodes]) if (node.dependsOn.some(id => affected.has(id))) affected.add(node.id);
    }
    for (const id of affected) {
      const node = byId.get(id), state = states.find(item => item.id === id)?.state;
      if (node && state !== 'pending' && (node.mode === 'write' || node.mode === 'review' || node.mode === 'plan')) throw new Error(`Revision affects already attempted ${node.mode} ${id}; no implicit replay allowed.`);
    }
    const invalidated = [...affected].filter(id => byId.has(id));
    const needed = plan.nodes.filter(node => affected.has(node.id) || states.find(item => item.id === node.id)?.state === 'pending').length;
    if (needed > remainingAgents) throw new Error('Revision exceeds remaining approved launch budget; no refund/reset or automatic increase.');
    const body = { version: current.version + 1, parentHash: current.hash, plan, changed, invalidated, retained: states.filter(state => state.state === 'completed' && !affected.has(state.id)).map(state => state.id), remainingAgents };
    const proposal = { ...body, hash: fingerprint(body) };
    this.pending = proposal.hash;
    return structuredClone(proposal);
  }
  accept(proposal: PlanRevision): void {
    const { hash, ...body } = proposal;
    if (!this.pending || hash !== this.pending || hash !== fingerprint(body) || proposal.parentHash !== this.versions.at(-1)!.hash || proposal.version !== this.versions.length + 1) throw new Error('Stale or modified revision approval.');
    this.versions.push(structuredClone(proposal)); this.pending = undefined;
  }
  discard(): void { this.pending = undefined; }
}
