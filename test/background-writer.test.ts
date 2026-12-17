import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { CheckRunner } from '../src/checks.ts';
import { inspectRepository } from '../src/workspace.ts';
import { digest } from '../src/evidence.ts';
import { parsePlan } from '../src/plan.ts';
import { BackgroundUI } from '../src/background-ui.ts';
import { mockDialog } from './fixtures/dialog.ts';
import { launchSupervisor, request, readState, type Job, type ApprovedScope } from '../src/supervisor.ts';

const enabled = process.env.PI_WORKFLOWS_DOCKER_TESTS === '1';
const worker = fileURLToPath(new URL('./fixtures/supervisor-worker.ts', import.meta.url));
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function wait(job: Job, stage?: string) {
  for (let n = 0; n < 150; n++) { const state = await readState(job); if (stage ? state.stage === stage : ['completed', 'failed', 'cancelled'].includes(state.stage)) return state; await pause(100); }
  throw new Error('Background writer did not reach expected stage.');
}
async function fixture(t: TestContext, multiple = false) {
  const root = await fs.mkdtemp(join(tmpdir(), 'pi-bg-writer-')); const cwd = join(root, 'repo'); await fs.mkdir(cwd);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-C', cwd, ...args], { env });
  git('-c', 'init.templateDir=', 'init', '-q'); await fs.writeFile(join(cwd, 'file.txt'), 'old\n'); git('add', 'file.txt');
  if (multiple) { await fs.writeFile(join(cwd, 'other.txt'), 'old\n'); git('add', 'other.txt'); }
  git('commit', '-qm', 'Base');
  const plan = parsePlan({ title: 'Background verified writer', provider: 'test', model: 'selected-model', defaultEffort: 'low', concurrency: 1, background: { onExit: 'continue' }, limits: { maxAgents: multiple ? 3 : 2, maxDurationSeconds: multiple ? 30 : 5 }, nodes: [
    { id: 'write', title: 'Writer', task: 'Update file.txt.', expectedResult: 'JSON changes.', dependsOn: [], mode: 'write', writePaths: ['file.txt'] },
    ...(multiple ? [{ id: 'second', title: 'Second writer', task: 'Update other.txt.', expectedResult: 'JSON changes.', dependsOn: [], mode: 'write', writePaths: ['other.txt'] }] : []),
    { id: 'review', title: 'Reviewer', task: 'Review evidence.', expectedResult: 'Review JSON.', dependsOn: multiple ? ['write', 'second'] : ['write'], mode: 'review' },
  ], checks: [{ id: 'content', image: 'alpine:latest', argv: ['/bin/sh', '-c', multiple ? 'test "$(cat file.txt)" = new || test "$(cat other.txt)" = new' : "printf 'new\\n' | cmp -s - file.txt"], timeoutSeconds: 10 }] });
  const repository = await inspectRepository(cwd);
  const runner = await CheckRunner.prepare(plan.checks!, new AbortController().signal);
  const scope: ApprovedScope = { repository: { root: repository.root, base: repository.base, sha256: digest(JSON.stringify(repository)) }, pinnedChecks: runner.checks }; await runner.dispose();
  const history = join(root, 'history'); const entries: any[] = [];
  let confirm: (title: string) => Promise<boolean> = async () => true;
  const pi = { appendEntry: (customType: string, data: unknown) => entries.push({ type: 'custom', customType, data }) } as unknown as ExtensionAPI;
  const ctx = { cwd, mode: 'tui', hasUI: true, sessionManager: { getSessionId: () => 'owner', getEntries: () => entries }, ui: { confirm: (title: string) => confirm(title), custom: mockDialog(title => confirm(title)) } } as unknown as ExtensionContext;
  const ui = new BackgroundUI(pi, history, () => {}, worker); let job: Job | undefined;
  t.after(async () => {
    await ui.detach();
    if (job) { try { const state = await readState(job); await request(job, state.session, state.client, 'cancel'); } catch {} try { await wait(job); } catch {} }
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, cwd, history, scope, plan, ui, ctx, git, setConfirm: (value: typeof confirm) => { confirm = value; }, start: async () => job = await ui.start(ctx, plan, new AbortController().signal, scope), own: (value: Job) => { job = value; } };
}

test('multiple background writers publish only combined evidence after adoption; original and private areas stay separate', { skip: !enabled }, async t => {
  const f = await fixture(t, true); const job = await f.start();
  const pending = await wait(job, 'awaiting_publication'); assert.equal(pending.verification?.status, 'passed');
  assert.equal(pending.budget?.launched, 3); assert.deepEqual(pending.publication!.proposal.paths, ['file.txt', 'other.txt']);
  const writers = pending.records.filter(record => record.mode === 'write');
  assert.equal(new Set(writers.map(record => record.workspace)).size, 2);
  assert.equal(new Set(writers.map(record => record.integrationWorkspace)).size, 1);
  assert.equal(await fs.readFile(join(writers[1]!.workspace!, 'file.txt'), 'utf8'), 'old\n');
  const adopted = await request(job, 'new-owner', 'new-client', 'adopt', { generation: pending.generation });
  await assert.rejects(() => request(job, 'new-owner', 'new-client', 'publication', { decision: { ...pending.publication!, accepted: true } }), /Stale/);
  await request(job, 'new-owner', 'new-client', 'publication', { decision: { ...adopted.publication!, accepted: true } });
  const done = await wait(job); assert.equal(done.stage, 'completed'); assert.equal(done.result.details.budget.launched, 3);
  const diff = await fs.readFile(done.result.details.patch.path, 'utf8'); assert.match(diff, /a\/file.txt/); assert.match(diff, /a\/other.txt/);
  assert.equal(await fs.readFile(join(f.cwd, 'file.txt'), 'utf8'), 'old\n'); assert.equal(await fs.readFile(join(f.cwd, 'other.txt'), 'utf8'), 'old\n');
  assert.equal(f.git('status', '--porcelain').length, 0); assert.equal((f.git('worktree', 'list', '--porcelain').toString().match(/^worktree /gm) ?? []).length, 1);
});

test('verified writer runs once in background, pauses beyond agent deadline, then human publishes exact persistent diff', { skip: !enabled }, async t => {
  const f = await fixture(t); const job = await f.start();
  const pending = await wait(job, 'awaiting_publication'); assert.equal(pending.verification?.status, 'passed');
  await pause(5500); assert.equal((await readState(job)).stage, 'awaiting_publication');
  await f.ui.command('review', job.control.id, f.ctx);
  const done = await wait(job); assert.equal(done.stage, 'completed');
  assert.equal(done.result.details.verification.status, 'passed'); assert.equal(done.result.details.budget.launched, 2);
  assert.match(await fs.readFile(done.result.details.patch.path, 'utf8'), /\+new/);
  assert.equal(await fs.readFile(join(f.cwd, 'file.txt'), 'utf8'), 'old\n'); assert.equal(f.git('status', '--porcelain').length, 0);
  await assert.rejects(() => request(job, 'owner', 'unused', 'publication', { decision: { ...pending.publication!, accepted: true } }), /ENOENT|ECONNREFUSED|adopt|Stale/);
});

test('owner adoption invalidates old publication response; declining does not publish', { skip: !enabled }, async t => {
  const f = await fixture(t);
  const job = await launchSupervisor(join(f.history, 'supervisors'), f.history, f.cwd, 'owner', 'client', f.plan, undefined, worker, f.scope); f.own(job);
  const pending = await wait(job, 'awaiting_publication');
  const adopted = await request(job, 'new-owner', 'new-client', 'adopt', { generation: pending.generation });
  assert.notEqual(adopted.publication!.id, pending.publication!.id);
  await assert.rejects(() => request(job, 'new-owner', 'new-client', 'publication', { decision: { ...pending.publication!, accepted: true } }), /Stale/);
  await request(job, 'new-owner', 'new-client', 'publication', { decision: { ...adopted.publication!, accepted: false } });
  const done = await wait(job); assert.equal(done.result.details.patch.state, 'declined'); assert.equal(done.result.details.patch.path, undefined);
  assert.equal(done.result.details.budget.launched, 2);
});

test('workspace mutation during the human dialog cannot reuse the accepted proof', { skip: !enabled }, async t => {
  const f = await fixture(t); const job = await f.start(); const pending = await wait(job, 'awaiting_publication');
  f.setConfirm(async title => { if (title.includes('Guardar este parche')) await fs.writeFile(join(pending.records.find(record => record.mode === 'write')!.workspace!, 'file.txt'), 'tampered'); return true; });
  await f.ui.command('review', job.control.id, f.ctx);
  const done = await wait(job); assert.equal(done.stage, 'failed');
  assert.equal(done.result?.details.patch.path, undefined); assert.match(done.error ?? JSON.stringify(done.result), /changed|failed/i);
  assert.equal(await fs.readFile(join(f.cwd, 'file.txt'), 'utf8'), 'old\n');
});

test('cancellation before decision invalidates challenge and leaves original untouched', { skip: !enabled }, async t => {
  const f = await fixture(t); const job = await f.start(); const pending = await wait(job, 'awaiting_publication');
  await f.ui.cancelSelected(job.control.id);
  const done = await wait(job); assert.equal(done.stage, 'cancelled'); assert.equal(done.result?.details.patch.path, undefined);
  assert.equal(await fs.readFile(join(f.cwd, 'file.txt'), 'utf8'), 'old\n');
  assert.equal(pending.budget?.launched, 2);
});

test('source changed since TUI approval fails before any model delegation', { skip: !enabled }, async t => {
  const f = await fixture(t); await fs.writeFile(join(f.cwd, 'file.txt'), 'user edit\n');
  const job = await f.start(); const done = await wait(job); assert.equal(done.stage, 'failed'); assert.equal(done.records.length, 0);
  assert.equal(await fs.readFile(join(f.cwd, 'file.txt'), 'utf8'), 'user edit\n');
});
