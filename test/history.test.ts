import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { RunHistory, loadHistory } from '../src/history.ts';
import { atomicJSON, privateBytes } from '../src/storage.ts';
import { EvidenceStore } from '../src/evidence.ts';
import { parsePlan } from '../src/plan.ts';
import type { RunRecord } from '../src/dashboard.ts';

const gitEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { env: gitEnv });
async function fixture(t: TestContext, committed = false) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'pi-history-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const cwd = join(directory, 'project'); await fs.mkdir(cwd, { mode: 0o700 });
  await fs.writeFile(join(cwd, 'file.txt'), 'original\n');
  if (committed) {
    git('-c', 'init.templateDir=', 'init', '-q', cwd);
    git('-C', cwd, 'add', 'file.txt');
    git('-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Baseline');
  }
  return { directory, cwd, root: join(directory, 'history') };
}
const plan = parsePlan({ title: 'Saved reader', provider: 'test', model: 'test-model', defaultEffort: 'off', concurrency: 1, nodes: [{ id: 'read', title: 'Reader', task: 'Read.', expectedResult: 'Text.', dependsOn: [] }] });
async function completed(f: { root: string; cwd: string }) {
  const history = await RunHistory.start(f.root, f.cwd, 'session', { plan });
  const store = await EvidenceStore.create(plan.limits!.maxResultBytesTotal!, history.directory);
  const artifact = await store.save('node-read-result', 'result', 'saved result', 'txt', 'read');
  history.event('read', { type: 'configured', effort: 'off' });
  const nodes: RunRecord[] = [{ id: 'w1/read', nodeId: 'read', status: 'completed', contractValidated: true, resultRef: artifact.ref, provider: plan.provider, model: plan.model, startedAt: Date.now(), finishedAt: Date.now(), activity: 'Completed', usage: { tokens: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, total: 5 }, final: false } }];
  await history.checkpoint({ stage: 'reader-accepted', report: { nodes }, artifacts: store.catalog() });
  await history.commit(await store.finish({ state: 'completed', nodes }));
  return { history, store, artifact };
}

test('committed results survive a fresh loader with unique identity, private files and unknown costs preserved', async t => {
  const f = await fixture(t, true); const { history } = await completed(f);
  const result = await loadHistory(f.root, f.cwd);
  assert.deepEqual(result.warnings, []); assert.equal(result.runs.length, 1);
  const saved = result.runs[0]![0]!;
  assert.equal(saved.result, 'saved result'); assert.equal(saved.status, 'completed');
  assert.equal(saved.runId, history.identity.id); assert.match(saved.recovery!, /Confirmed.*current/);
  assert.equal(saved.usage?.cost, undefined); assert.equal(saved.usage?.final, false);
  const other = await RunHistory.start(f.root, f.cwd, 'session', { plan });
  assert.notEqual(other.identity.id, history.identity.id);
  assert.equal((await fs.stat(join(history.directory, 'commit.json'))).mode & 0o777, 0o600);
  await assert.rejects(() => history.commit('bad'), /already committed/);
});

for (const stage of ['identity', 'result', 'checkpoint', 'temporary', 'manifest', 'commit']) test(`SIGKILL after ${stage} never replays effects or promotes uncertain writes`, async t => {
  const f = await fixture(t);
  const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/history-crash.ts', import.meta.url)), f.root, f.cwd, stage], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = ''; child.stderr.on('data', bytes => { stderr += bytes; });
  t.after(() => { child.kill('SIGKILL'); });
  let line = '';
  for await (const bytes of child.stdout) { line += bytes; if (line.includes('\n')) break; }
  assert.ok(line.includes('\n'), stderr);
  const exit = once(child, 'exit'); child.kill('SIGKILL'); await exit;
  const loaded = await loadHistory(f.root, f.cwd);
  assert.deepEqual(loaded.warnings, []); assert.equal(loaded.runs.length, 1);
  const [read, write] = loaded.runs[0]!;
  assert.equal(write!.status, stage === 'commit' ? 'unverified' : 'uncertain');
  assert.equal(read!.status, ['identity', 'result'].includes(stage) ? 'interrupted' : 'completed');
  assert.equal(read!.result, ['identity', 'result'].includes(stage) ? undefined : 'confirmed read\n');
  assert.equal(await fs.readFile(join(f.cwd, 'file.txt'), 'utf8'), 'original\n');
});

test('changing Git HEAD invalidates saved freshness without changing the archived result', async t => {
  const f = await fixture(t, true); await completed(f);
  await fs.writeFile(join(f.cwd, 'file.txt'), 'new\n');
  git('-C', f.cwd, 'add', 'file.txt');
  git('-C', f.cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'New base');
  const loaded = await loadHistory(f.root, f.cwd);
  assert.equal(loaded.runs[0]![0]!.status, 'stale');
  assert.equal(loaded.runs[0]![0]!.result, 'saved result');
});

for (const target of ['artifact', 'manifest', 'identity', 'journal', 'commit', 'symlink', 'hardlink']) test(`corrupt ${target} is rejected rather than restored as success`, async t => {
  const f = await fixture(t, true); const { history, artifact } = await completed(f);
  const path = target === 'artifact' || target === 'symlink' || target === 'hardlink' ? artifact.path : join(history.directory, `${target === 'journal' ? 'journal.jsonl' : target + '.json'}`);
  if (target === 'symlink' || target === 'hardlink') {
    const outside = join(f.directory, 'outside'); await fs.rename(path, outside);
    if (target === 'symlink') await fs.symlink(outside, path); else await fs.link(outside, path);
  } else await fs.writeFile(path, 'corrupt');
  const loaded = await loadHistory(f.root, f.cwd);
  assert.equal(loaded.runs.length, 0); assert.equal(loaded.warnings.length, 1);
});

test('checkpoint writes are serialized and incomplete temporary files cannot replace committed state', async t => {
  const f = await fixture(t); const history = await RunHistory.start(f.root, f.cwd, 'session', { plan });
  await Promise.all([history.checkpoint({ stage: 'one', report: { nodes: [] }, artifacts: [] }), history.checkpoint({ stage: 'two', report: { nodes: [] }, artifacts: [] })]);
  assert.equal(JSON.parse(await fs.readFile(join(history.directory, 'checkpoint.json'), 'utf8')).stage, 'two');
  await fs.writeFile(join(history.directory, 'checkpoint.json.unfinished.tmp'), 'invalid', { mode: 0o600 });
  assert.equal((await loadHistory(f.root, f.cwd)).runs.length, 1);
  await assert.rejects(() => atomicJSON(join(history.directory, 'oversized.json'), { text: 'x'.repeat(2 * 1024 * 1024) }), /size limit/);
});

test('history is scoped to canonical cwd; unknown formats/unsafe directories never execute recovery', async t => {
  const f = await fixture(t); const { history } = await completed(f);
  const other = join(f.directory, 'other'); await fs.mkdir(other);
  assert.equal((await loadHistory(f.root, other)).runs.length, 0);
  const identity = JSON.parse(await fs.readFile(join(history.directory, 'identity.json'), 'utf8'));
  identity.version = 99; await atomicJSON(join(history.directory, 'identity.json'), identity);
  assert.equal((await loadHistory(f.root, f.cwd)).warnings.length, 1);
  const project = dirname(history.directory); const moved = project + '-moved';
  await fs.rename(project, moved); await fs.symlink(moved, project);
  await assert.rejects(() => loadHistory(f.root, f.cwd), /private directory/);
});

test('failed metadata publication preserves existing files; unsafe/oversized reads fail closed', async t => {
  const f = await fixture(t); const path = join(f.directory, 'checkpoint.json');
  await atomicJSON(path, { stage: 'confirmed' });
  const blocked = join(f.directory, 'blocked'); await fs.mkdir(blocked);
  await fs.writeFile(join(blocked, 'keep.txt'), 'keep');
  await assert.rejects(() => atomicJSON(blocked, { stage: 'new' }), /EISDIR|ENOTEMPTY|EPERM/);
  assert.equal(await fs.readFile(join(blocked, 'keep.txt'), 'utf8'), 'keep');
  assert.deepEqual(JSON.parse((await privateBytes(path, 1024)).toString()), { stage: 'confirmed' });
  await assert.rejects(() => privateBytes(path, 1), /size/);
});
