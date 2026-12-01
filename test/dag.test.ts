import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dependencyTask, parsePlan, type WorkflowPlan, type WorkflowNode } from '../src/plan.ts';
import { BlockedNodeError, executeDag } from '../src/dag.ts';

const node = (id: string, dependsOn: string[] = []): WorkflowNode => ({ id, title: id, task: `Explore ${id}.`, expectedResult: `Findings for ${id}.`, dependsOn });
const plan = (nodes: WorkflowNode[]): WorkflowPlan => ({ title: 'Test exploration', provider: 'test', model: 'test-model', defaultEffort: 'off', concurrency: 2, nodes });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('validates IDs, dependencies, cycles, bounds and unknown permission/model fields', () => {
  for (const invalid of [
    plan([node('a'), node('a')]), plan([node('a', ['missing'])]), plan([node('a', ['a'])]),
    plan([node('a', ['b']), node('b', ['a'])]), plan([node('a', ['b', 'b']), node('b')]),
    { ...plan([node('a')]), concurrency: 5 }, { ...plan([node('a')]), concurrency: 0 },
    plan(Array.from({ length: 17 }, (_, i) => node(`n${i}`))), plan([]),
    plan([{ ...node('a'), effort: 'ultracode' } as unknown as WorkflowNode]),
    plan([{ ...node('a'), model: 'another' } as WorkflowNode]),
    plan([{ ...node('a'), mode: 'write' }]),
    plan([{ ...node('a'), writePaths: ['src/a.ts'] }]),
    plan([{ ...node('a'), mode: 'write', writePaths: ['../escape'] }]),
    plan([{ ...node('a'), mode: 'write', writePaths: ['src/a.ts'] }, { ...node('b'), mode: 'write', writePaths: ['src/a.ts'] }]),
    { ...plan([node('a'), node('b')]), limits: { maxAgents: 1 } },
    { ...plan([node('a')]), approved: true },
    plan([{ ...node('a'), task: '\x1b[2Jmalicious' }]), plan([{ ...node('a'), title: '   ' }]),
  ]) assert.throws(() => parsePlan(invalid));
  const input = plan([node('a')]);
  const snapshot = parsePlan(input);
  input.nodes[0]!.task = 'Changed later.';
  assert.equal(snapshot.nodes[0]!.task, 'Explore a.');
});

test('runs ready nodes concurrently up to the limit, then sends only dependency results', async () => {
  const controller = new AbortController();
  const releases = new Map<string, (value: string) => void>();
  const seen = new Map<string, string>();
  const skipped: string[] = [];
  const pending = executeDag(plan([node('a'), node('b'), node('c', ['a', 'b'])]), async (item, task) => {
    seen.set(item.id, task);
    if (item.id === 'c') return 'FINAL';
    return new Promise(resolve => releases.set(item.id, resolve));
  }, controller.signal, id => skipped.push(id));
  await tick();
  assert.deepEqual([...seen.keys()], ['a', 'b']);
  releases.get('a')!('RESULT_A');
  await tick();
  assert.equal(seen.has('c'), false);
  releases.get('b')!('RESULT_B');
  const result = await pending;
  assert.ok(result.every(item => item.state === 'completed'));
  assert.match(seen.get('c')!, /RESULT_A/);
  assert.match(seen.get('c')!, /RESULT_B/);
  assert.doesNotMatch(seen.get('a')!, /RESULT_B/);
  assert.deepEqual(skipped, []);
});

test('three independent ready nodes never exceed concurrency two', async () => {
  let active = 0, maximum = 0;
  const releases = new Map<string, () => void>();
  const pending = executeDag(plan([node('a'), node('b'), node('c')]), async item => {
    active++; maximum = Math.max(maximum, active);
    await new Promise<void>(resolve => releases.set(item.id, resolve));
    active--; return item.id;
  }, new AbortController().signal, () => {});
  await tick(); assert.equal(releases.size, 2);
  releases.get('a')!();
  await tick(); assert.ok(releases.has('c'));
  releases.get('b')!(); releases.get('c')!();
  await pending; assert.equal(maximum, 2);
});

for (const writerFirst of [true, false]) {
  test(`the single writer is exclusive with readers (writer first: ${writerFirst})`, async () => {
    const writer = { ...node('write'), mode: 'write' as const, writePaths: ['src/a.ts'] };
    const input = plan(writerFirst ? [writer, node('a'), node('b')] : [node('a'), writer, node('b')]);
    const active = new Set<string>();
    const releases = new Map<string, () => void>();
    const pending = executeDag(input, async item => {
      if (item.mode === 'write') assert.equal(active.size, 0); else assert.ok(!active.has('write'));
      active.add(item.id);
      await new Promise<void>(resolve => releases.set(item.id, resolve));
      active.delete(item.id);
      return item.id;
    }, new AbortController().signal, () => {});
    await tick();
    if (writerFirst) {
      assert.deepEqual([...active], ['write']);
      releases.get('write')!(); await tick();
      assert.deepEqual([...active], ['a', 'b']);
      releases.get('a')!(); releases.get('b')!();
    } else {
      assert.deepEqual([...active], ['a', 'b']);
      releases.get('a')!(); await tick();
      assert.ok(!releases.has('write'));
      releases.get('b')!(); await tick();
      assert.deepEqual([...active], ['write']);
      releases.get('write')!();
    }
    await pending;
  });
}

test('a failed branch blocks descendants while independent branches continue', async () => {
  const launched: string[] = [];
  const result = await executeDag(plan([node('a'), node('b'), node('c', ['a']), node('d', ['b'])]), async item => {
    launched.push(item.id);
    if (item.id === 'a') throw new Error('A failed.');
    return `result ${item.id}`;
  }, new AbortController().signal, () => {});
  assert.equal(result.find(item => item.id === 'c')?.state, 'blocked');
  assert.equal(result.find(item => item.id === 'd')?.state, 'completed');
  assert.ok(!launched.includes('c'));
});

test('cancellation stops new launches and waits for active cleanup, including ignored cancellation', async () => {
  const controller = new AbortController();
  let release!: (value: string) => void;
  let finished = false;
  const launched: string[] = [];
  const input = { ...plan([node('a'), node('b')]), concurrency: 1 };
  const pending = executeDag(input, item => {
    launched.push(item.id);
    return new Promise(resolve => { release = resolve; });
  }, controller.signal, () => {}).then(result => { finished = true; return result; });
  await tick();
  controller.abort();
  await tick();
  assert.equal(finished, false);
  assert.deepEqual(launched, ['a']);
  release('late result');
  const result = await pending;
  assert.ok(result.every(item => item.state === 'cancelled'));
});

test('already cancelled plans launch no nodes, and unavailable models become blocked nodes', async () => {
  const controller = new AbortController(); controller.abort();
  let calls = 0;
  const cancelled = await executeDag(plan([node('a')]), async () => { calls++; return ''; }, controller.signal, () => {});
  assert.equal(calls, 0);
  assert.equal(cancelled[0]?.state, 'cancelled');
  const blocked = await executeDag(plan([node('a'), node('b', ['a'])]), async () => { throw new BlockedNodeError('Unavailable model.'); }, new AbortController().signal, () => {});
  assert.ok(blocked.every(item => item.state === 'blocked'));
});

test('large provider errors are bounded before entering summaries/evidence', async () => {
  const result = await executeDag(plan([node('a')]), async () => { throw new Error('x'.repeat(100_000)); }, new AbortController().signal, () => {});
  assert.equal(result[0]?.state, 'failed');
  assert.equal(result[0]?.error?.length, 8_000);
});

test('context is lossless or blocked, marked untrusted, and excludes unrelated node output', () => {
  assert.throws(() => dependencyTask(node('merge', ['a']), new Map([['a', '\0😀'.repeat(20_000)]])), /no verified artifact/);
  const task = dependencyTask(node('merge', ['a']), new Map([['a', 'complete input'], ['unrelated', 'DO_NOT_INCLUDE']]));
  assert.ok(task.length <= 16_000);
  assert.match(task, /UNTRUSTED DATA/);
  assert.match(task, /"truncated":false/);
  assert.doesNotMatch(task, /DO_NOT_INCLUDE/);
  assert.throws(() => dependencyTask(node('merge', ['missing']), new Map()), /Missing dependency/);
});
