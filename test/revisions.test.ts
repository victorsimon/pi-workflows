import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePlan, type WorkflowNode } from '../src/plan.ts';
import { RevisionBook } from '../src/revisions.ts';
import { executeDag, type NodeResult } from '../src/dag.ts';

const node = (id: string, dependsOn: string[] = [], mode: 'read' | 'write' | 'plan' = 'read'): WorkflowNode => ({ id, title: id, task: id, expectedResult: 'Text.', dependsOn, mode, ...(mode === 'write' ? { writePaths: ['file.txt'] } : {}) });
const plan = (nodes: WorkflowNode[], maxRevisions = 1) => parsePlan({ title: 'Dynamic', provider: 'test', model: 'test', defaultEffort: 'off', concurrency: 1, limits: { maxAgents: 12 }, maxRevisions, nodes });
const pending = (nodes: WorkflowNode[]): NodeResult[] => nodes.map(node => ({ id: node.id, state: 'pending' }));

test('revision admits explicit new stages only after approval, conserving completed work', async () => {
  const p = plan([node('a'), node('planner', ['a'], 'plan'), node('final', ['planner'])]);
  const calls: string[] = []; let approved = false;
  const result = await executeDag(p, async n => {
    calls.push(n.id);
    if (n.mode === 'plan') return JSON.stringify({ addNodes: [node('extra', ['planner'])], replaceNodes: [node('final', ['planner', 'extra'])] });
    if (n.id === 'extra') assert.equal(approved, true);
    return n.id;
  }, new AbortController().signal, () => {}, { remainingAgents: () => 10, approve: async proposal => { assert.equal(proposal.version, 2); assert.ok(proposal.retained.includes('a')); approved = true; return true; }, applied: async () => {} });
  assert.deepEqual(calls, ['a', 'planner', 'extra', 'final']); assert.ok(result.every(n => n.state === 'completed'));
});

test('completed independent reader and its transitive consumers rerun, never consuming obsolete output', async () => {
  const p = plan([node('a'), node('consumer', ['a']), node('discovery'), node('planner', ['discovery'], 'plan'), node('final', ['planner', 'consumer'])]);
  const calls: string[] = []; let revision = 1;
  await executeDag(p, async (n, task) => {
    calls.push(n.id);
    if (n.mode === 'plan') return JSON.stringify({ addNodes: [], replaceNodes: [{ ...node('a'), task: 'NEW' }] });
    if (n.id === 'a') return n.task === 'NEW' ? 'NEW_RESULT' : 'OLD_RESULT';
    if (n.id === 'consumer' && revision === 2) { assert.match(task, /NEW_RESULT/); assert.doesNotMatch(task, /OLD_RESULT/); }
    return n.id;
  }, new AbortController().signal, () => {}, { remainingAgents: () => 8, approve: async proposal => { assert.deepEqual(new Set(proposal.invalidated), new Set(['a', 'consumer', 'final'])); return true; }, applied: async () => { revision = 2; } });
  assert.equal(calls.filter(id => id === 'a').length, 2); assert.equal(calls.filter(id => id === 'consumer').length, 2);
  assert.equal(calls.filter(id => id === 'discovery').length, 1); assert.equal(calls.filter(id => id === 'planner').length, 1);
});

test('declined revision launches no proposed work and blocks its dependent stages', async () => {
  const p = plan([node('planner', [], 'plan'), node('final', ['planner'])]);
  const calls: string[] = [];
  const result = await executeDag(p, async n => { calls.push(n.id); return JSON.stringify({ addNodes: [node('extra')], replaceNodes: [] }); }, new AbortController().signal, () => {}, { remainingAgents: () => 10, approve: async () => false, applied: async () => { assert.fail(); } });
  assert.deepEqual(calls, ['planner']); assert.equal(result.find(n => n.id === 'final')!.state, 'blocked');
});

test('planner is exclusive; revision cannot race active readers', async () => {
  const p = { ...plan([node('a'), node('b'), node('planner', ['a'], 'plan')]), concurrency: 2 };
  let active = 0;
  await executeDag(p, async n => {
    if (n.mode === 'plan') { assert.equal(active, 0); return JSON.stringify({ addNodes: [node('extra')], replaceNodes: [] }); }
    active++; await new Promise(resolve => setTimeout(resolve, 5)); active--; return n.id;
  }, new AbortController().signal, () => {}, { remainingAgents: () => 8, approve: async () => true, applied: async () => {} });
});

test('revision enforces CAS, no concurrent proposal, no refunds, scope/model/cycle limits', () => {
  const p = plan([node('a'), node('writer', ['a'], 'write')]); const states = pending(p.nodes);
  const book = new RevisionBook(p); const patch = JSON.stringify({ addNodes: [node('extra')], replaceNodes: [] });
  const proposal = book.propose(patch, states, 10);
  assert.throws(() => book.propose(patch, states, 10), /pending/);
  assert.throws(() => book.accept({ ...proposal, parentHash: 'wrong' }), /Stale/);
  book.accept(proposal); assert.equal(book.versions.length, 2);
  assert.throws(() => book.propose(patch, states, 10), /cycle limit/);
  for (const bad of [
    { addNodes: [node('newwriter', [], 'write')], replaceNodes: [] },
    { addNodes: [], replaceNodes: [{ ...node('writer', ['a'], 'write'), writePaths: ['other.txt'] }] },
    { addNodes: [], replaceNodes: [], model: 'other' },
    { addNodes: [], replaceNodes: [], limits: { maxAgents: 16 } },
    { addNodes: [node('cycle', ['cycle'])], replaceNodes: [] },
  ]) assert.throws(() => new RevisionBook(p).propose(JSON.stringify(bad), states, 10));
  assert.throws(() => new RevisionBook(p).propose(patch, states, 1), /remaining approved/);
  const invalid = new RevisionBook(p); assert.throws(() => invalid.propose('not json', states, 10));
  assert.throws(() => invalid.propose(patch, states, 10), /cycle limit/);
});

test('completed writer/reviewer/planner cannot be invalidated and silently executed again', () => {
  const p = plan([node('a'), node('writer', ['a'], 'write')]);
  const states: NodeResult[] = p.nodes.map(n => ({ id: n.id, state: 'completed' }));
  assert.throws(() => new RevisionBook(p).propose(JSON.stringify({ addNodes: [], replaceNodes: [{ ...node('a'), task: 'changed' }] }), states, 10), /already attempted write/);
  const dynamic = plan([node('a'), node('planner', ['a'], 'plan')]);
  assert.throws(() => new RevisionBook(dynamic).propose(JSON.stringify({ addNodes: [], replaceNodes: [{ ...node('a'), task: 'changed' }] }), dynamic.nodes.map(n => ({ id: n.id, state: 'completed' })), 10), /already attempted plan/);
});

test('dynamic approval is opt-in and a failed application cannot admit new work', async () => {
  assert.throws(() => parsePlan({ ...plan([node('p', [], 'plan')]), maxRevisions: 0 }), /maxRevisions/);
  assert.equal(parsePlan({ ...plan([node('p', [], 'plan')]), background: { onExit: 'continue' } }).background?.onExit, 'continue');
  const p = plan([node('p', [], 'plan'), node('later', ['p'])]);
  const calls: string[] = [];
  await assert.rejects(() => executeDag(p, async n => { calls.push(n.id); return JSON.stringify({ addNodes: [node('extra')], replaceNodes: [] }); }, new AbortController().signal, () => {}, { remainingAgents: () => 10, approve: async () => true, applied: async () => { throw new Error('disk failure'); } }), /disk failure/);
  assert.deepEqual(calls, ['p']);
});
