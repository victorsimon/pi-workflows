import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WriteWorkspace, inspectRepository } from '../src/workspace.ts';
import { parsePlan, type WorkflowNode } from '../src/plan.ts';
import { executeDag } from '../src/dag.ts';
import { RevisionBook } from '../src/revisions.ts';
import { RunHistory, loadHistory } from '../src/history.ts';

const writer = (id: string, paths: string[] = [`${id}.txt`]): WorkflowNode => ({ id, title: id, task: id, expectedResult: 'JSON changes.', mode: 'write', writePaths: paths, dependsOn: [] });
const plan = (nodes: WorkflowNode[]) => ({ title: 'Multiple writers', provider: 'test', model: 'test', concurrency: 4, defaultEffort: 'low', nodes });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
async function fixture(t: TestContext) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'pi-integration-'));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-C', directory, ...args], { env, encoding: 'utf8' });
  git('-c', 'init.templateDir=', 'init', '-q');
  for (const path of ['a.txt', 'b.txt']) await fs.writeFile(join(directory, path), 'old\n');
  git('add', '.'); git('commit', '-qm', 'Base');
  const repository = await inspectRepository(directory); const trees: WriteWorkspace[] = [];
  t.after(async () => { for (const tree of trees.reverse()) await tree.dispose(); await fs.rm(directory, { recursive: true, force: true }); });
  return { repository, git, directory, tree: async () => { const tree = await WriteWorkspace.create(repository); trees.push(tree); return tree; } };
}

test('conservative writer areas: four writers/eight files total, no overlap, aliases or partial final reviewer', () => {
  assert.equal(parsePlan(plan([writer('a'), writer('b')])).nodes.length, 2);
  for (const nodes of [
    [writer('a'), writer('b', ['a.txt'])], [writer('a', ['A.txt']), writer('b', ['a.txt'])],
    [writer('a', ['src']), writer('b', ['src/b.txt'])], [writer('a', ['src/a.txt']), writer('b', ['SRC/b.txt'])],
    ['a','b','c','d','e'].map(id => writer(id)),
    [writer('a', ['a','b','c','d','e']), writer('b', ['f','g','h','i'])],
    [writer('a'), writer('b'), { id: 'review', title: 'Review', task: 'Review', expectedResult: 'JSON', mode: 'review' as const, dependsOn: ['a'] }],
  ]) assert.throws(() => parsePlan(plan(nodes)));
});

test('multiple writers remain exclusive against each other and against readers', async () => {
  const active = new Map<string, WorkflowNode>(); const release = new Map<string, () => void>();
  const input = plan([writer('a'), writer('b'), { id: 'read', title: 'Read', task: 'Read', expectedResult: 'Text', dependsOn: [] }]);
  const pending = executeDag(parsePlan(input), async node => {
    if (node.mode === 'write') assert.equal(active.size, 0); else assert.equal([...active.values()].some(n => n.mode === 'write'), false);
    active.set(node.id, node); await new Promise<void>(resolve => release.set(node.id, resolve)); active.delete(node.id); return node.id;
  }, new AbortController().signal, () => {});
  await tick(); assert.deepEqual([...active.keys()], ['a']); release.get('a')!();
  await tick(); assert.deepEqual([...active.keys()], ['b']); release.get('b')!();
  await tick(); assert.deepEqual([...active.keys()], ['read']); release.get('read')!();
  assert.ok((await pending).every(node => node.state === 'completed'));
});

test('sequential integration consumes exact checked snapshots from separate base worktrees, not previous writer state', async t => {
  const f = await fixture(t); const combined = await f.tree(), a = await f.tree(), b = await f.tree();
  await a.apply(JSON.stringify({ changes: [{ path: 'a.txt', content: 'A\n' }] }), ['a.txt']);
  await b.apply(JSON.stringify({ changes: [{ path: 'b.txt', content: 'B\n' }] }), ['b.txt']);
  const aHash = (await a.snapshot(['a.txt'])).hash; const bHash = (await b.snapshot(['b.txt'])).hash;
  const first = await combined.integrate(a, ['a.txt'], [], aHash);
  const second = await combined.integrate(b, ['b.txt'], ['a.txt'], bHash);
  assert.equal(first.afterHash, second.beforeHash);
  assert.equal(await fs.readFile(join(b.root, 'a.txt'), 'utf8'), 'old\n');
  const patch = await combined.patch(['a.txt','b.txt'], 8192); assert.match(patch.toString(), /\+A/); assert.match(patch.toString(), /\+B/);
  assert.equal(f.git('status', '--porcelain'), ''); assert.equal(await fs.readFile(join(f.directory, 'a.txt'), 'utf8'), 'old\n');
});

test('stale writer snapshot, tampered integration preimage, overlap, foreign base and abort are refused before integration', async t => {
  const f = await fixture(t); const combined = await f.tree(), source = await f.tree();
  await source.apply(JSON.stringify({ changes: [{ path: 'a.txt', content: 'A' }] }), ['a.txt']); const hash = (await source.snapshot(['a.txt'])).hash;
  await assert.rejects(() => combined.integrate(source, ['a.txt'], [], 'old hash'), /changed after individual checks/);
  assert.equal(await fs.readFile(join(combined.root, 'a.txt'), 'utf8'), 'old\n');
  await fs.writeFile(join(combined.root, 'a.txt'), 'conflicting local edit');
  await assert.rejects(() => combined.integrate(source, ['a.txt'], ['a.txt'], hash), /distinct/);
  await assert.rejects(() => combined.integrate(source, ['a.txt'], [], hash), /Out-of-scope/);
  await fs.writeFile(join(combined.root, 'a.txt'), 'old\n');
  const controller = new AbortController(); controller.abort(new Error('cancelled integration'));
  await assert.rejects(() => combined.integrate(source, ['a.txt'], [], hash, controller.signal), /cancelled integration/);
  const foreign = await fixture(t); const other = await foreign.tree();
  await assert.rejects(() => combined.integrate(other, ['a.txt'], [], hash), /same approved repository/);
});

test('a changed previous integration step cannot be silently folded into the combined proof', async t => {
  const f = await fixture(t); const combined = await f.tree(), a = await f.tree(), b = await f.tree();
  await a.apply(JSON.stringify({ changes: [{ path: 'a.txt', content: 'A' }] }), ['a.txt']);
  await b.apply(JSON.stringify({ changes: [{ path: 'b.txt', content: 'B' }] }), ['b.txt']);
  const first = await combined.integrate(a, ['a.txt'], [], (await a.snapshot(['a.txt'])).hash);
  await fs.writeFile(join(combined.root, 'a.txt'), 'mutation after first step');
  await assert.rejects(async () => combined.integrate(b, ['b.txt'], ['a.txt'], (await b.snapshot(['b.txt'])).hash, undefined, first.afterHash), /changed since previous step/);
  assert.equal(await fs.readFile(join(combined.root, 'b.txt'), 'utf8'), 'old\n');
});

test('incomplete multi-writer history restores both isolated areas as uncertain, never resumes integration', async t => {
  const f = await fixture(t); const a = await f.tree(), b = await f.tree(), combined = await f.tree();
  const root = await fs.mkdtemp(join(tmpdir(), 'pi-integration-history-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const p = parsePlan(plan([writer('a'), writer('b')]));
  const history = await RunHistory.start(root, f.directory, 'session', { plan: p }, f.repository);
  const records = p.nodes.map((node, i) => ({ nodeId: node.id, status: 'completed', contractValidated: true, workspace: [a,b][i]!.root, integrationWorkspace: combined.root }));
  await history.checkpoint({ stage: 'before-integration', report: { nodes: records as any }, artifacts: [] });
  const saved = await loadHistory(root, f.directory, history.identity.id);
  assert.deepEqual(saved.warnings, []); assert.deepEqual(saved.runs[0]!.map(r => r.status), ['uncertain','uncertain']);
  assert.deepEqual(saved.runs[0]!.map(r => r.workspace), [a.root,b.root]); assert.ok(saved.runs[0]!.every(r => r.integrationWorkspace === combined.root));
  assert.equal(f.git('status', '--porcelain'), '');
});

test('revisions cannot grant another writer or invalidate one already integrated', () => {
  const a = writer('a'), b = writer('b'); const p = parsePlan({ ...plan([a,b]), maxRevisions: 1 });
  assert.throws(() => new RevisionBook(p).propose(JSON.stringify({ addNodes: [writer('c')], replaceNodes: [] }), [{ id:'a',state:'pending' },{ id:'b',state:'pending' }], 4), /no new writer/);
  assert.throws(() => new RevisionBook(p).propose(JSON.stringify({ addNodes: [], replaceNodes: [{ ...a, task:'retry a' }] }), [{ id:'a',state:'completed' },{ id:'b',state:'pending' }], 4), /already attempted write/);
});
