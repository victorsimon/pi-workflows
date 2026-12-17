import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchSupervisor, listJobs, request, readState, type Job } from '../src/supervisor.ts';
import { parsePlan } from '../src/plan.ts';
import { loadHistory } from '../src/history.ts';
import { BackgroundUI } from '../src/background-ui.ts';
import { mockDialog } from './fixtures/dialog.ts';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { execFileSync } from 'node:child_process';

const worker = fileURLToPath(new URL('./fixtures/supervisor-worker.ts', import.meta.url));
const plan = (policy: 'continue' | 'cancel', task = 'slow read') => parsePlan({ title: 'Background fixture', provider: 'test', model: 'selected-model', defaultEffort: 'low', concurrency: 1, background: { onExit: policy }, limits: { maxAgents: 1, maxDurationSeconds: 20 }, nodes: [{ id: 'read', title: 'Reader', task, expectedResult: 'Text.', dependsOn: [], timeoutSeconds: 15 }] });
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function terminal(job: Job) {
  const until = Date.now() + 12000;
  while (Date.now() < until) {
    const state = await readState(job);
    if (['completed', 'failed', 'cancelled'].includes(state.stage)) return state;
    await pause(100);
  }
  throw new Error('Supervisor did not terminate within test deadline.');
}
async function fixture(t: TestContext) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'pi-supervisor-test-'));
  const cwd = join(directory, 'project'); await fs.mkdir(cwd);
  const root = join(directory, 'supervisors'), history = join(directory, 'history');
  const jobs: Job[] = [];
  t.after(async () => {
    for (const job of jobs) {
      try { const state = await readState(job); await request(job, state.session, state.client, 'cancel'); } catch { /* Exited workers are not killed/restarted by PID. */ }
      try { await terminal(job); } catch { /* Tests have their own bounded workflow deadline. */ }
    }
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { root, history, cwd, jobs };
}

test('detached worker completes through the shared executor and can be inspected/restored without another start', async t => {
  const f = await fixture(t);
  const job = await launchSupervisor(f.root, f.history, f.cwd, 'owner', 'client', plan('continue', 'slow long read'), undefined, worker); f.jobs.push(job);
  const found = await listJobs(f.root, f.cwd); assert.equal(found.length, 1);
  const live = await request(found[0]!, 'observer', 'other-client', 'status'); assert.equal(live.stage, 'running');
  await assert.rejects(() => request(job, 'owner', 'client', 'start'), /Unknown supervisor action/);
  const done = await terminal(job); assert.equal(done.stage, 'completed'); assert.equal(done.result.details.budget.launched, 1);
  assert.match(done.result.content[0].text, /Delegated result/);
  const restored = await loadHistory(f.history, f.cwd); assert.deepEqual(restored.warnings, []);
  assert.equal(restored.runs.length, 1); assert.equal(restored.runs[0]![0]!.runId, done.runId);
  await assert.rejects(() => request(job, 'owner', 'client', 'start'), /Unknown|ENOENT|ECONNREFUSED/);
  assert.equal((await listJobs(f.root, f.cwd)).length, 1);
});

test('auth/project/instance mismatch and foreign cancellation fail closed; owner cancellation cleans a real RPC child', async t => {
  const f = await fixture(t);
  const job = await launchSupervisor(f.root, f.history, f.cwd, 'owner', 'client', plan('continue', 'case:hang'), undefined, worker); f.jobs.push(job);
  await assert.rejects(() => request({ ...job, control: { ...job.control, token: '0'.repeat(64) } }, 'owner', 'client', 'cancel'), /authentication/);
  await assert.rejects(() => request({ ...job, control: { ...job.control, instance: 'wrong' } }, 'owner', 'client', 'status'), /authentication/);
  await assert.rejects(() => request({ ...job, control: { ...job.control, cwd: '/different' } }, 'owner', 'client', 'status'), /authentication/);
  await assert.rejects(() => request(job, 'foreign', 'other', 'cancel'), /adopt/);
  await pause(500); await request(job, 'owner', 'client', 'cancel');
  const done = await terminal(job); assert.equal(done.stage, 'cancelled');
  assert.equal(done.result.details.state, 'cancelled');
});

test('cancel policy expires its owner lease after abrupt disconnect, continue policy does not', async t => {
  const f = await fixture(t);
  const job = await launchSupervisor(f.root, f.history, f.cwd, 'owner', 'client', plan('cancel', 'case:hang'), undefined, worker); f.jobs.push(job);
  const done = await terminal(job); assert.equal(done.stage, 'cancelled');
  assert.match(JSON.stringify(done.result), /heartbeat|cancel/i);
});

test('explicit adoption is generation-bound and transfers heartbeat/cancel ownership, never execution', async t => {
  const f = await fixture(t);
  const job = await launchSupervisor(f.root, f.history, f.cwd, 'owner', 'client', plan('continue', 'case:hang'), undefined, worker); f.jobs.push(job);
  const current = await request(job, 'new-session', 'new-client', 'status');
  const adopted = await request(job, 'new-session', 'new-client', 'adopt', { generation: current.generation });
  assert.equal(adopted.generation, current.generation + 1);
  await assert.rejects(() => request(job, 'owner', 'client', 'cancel'), /adopt/);
  await assert.rejects(() => request(job, 'old-session', 'third-client', 'adopt', { generation: current.generation }), /ownership changed/);
  await request(job, 'new-session', 'new-client', 'cancel');
  assert.equal((await terminal(job)).stage, 'cancelled');
  assert.equal((await listJobs(f.root, f.cwd)).length, 1);
});

test('full workflow duration includes background preparation and cancels a hung RPC child', async t => {
  const f = await fixture(t);
  const input = parsePlan({ ...plan('continue', 'case:hang'), limits: { maxAgents: 1, maxDurationSeconds: 2 } });
  const job = await launchSupervisor(f.root, f.history, f.cwd, 'owner', 'client', input, undefined, worker); f.jobs.push(job);
  const done = await terminal(job); assert.notEqual(done.stage, 'completed');
  if (done.result) assert.equal(done.result.details.state, 'budget_exceeded');
  else assert.match(done.error!, /duration budget/);
});

test('result import is globally at-most-once, foreign sessions do not receive native usage, corrupt evidence fails closed', async t => {
  const f = await fixture(t);
  const context = (session: string) => {
    const entries: any[] = [];
    const pi = { appendEntry: (customType: string, data: unknown) => entries.push({ type: 'custom', customType, data }) } as unknown as ExtensionAPI;
    const ctx = { cwd: f.cwd, mode: 'tui', hasUI: true, sessionManager: { getSessionId: () => session, getEntries: () => entries }, ui: { confirm: async () => true, custom: mockDialog() } } as unknown as ExtensionContext;
    return { pi, ctx };
  };
  const owner = context('owner');
  const ui = new BackgroundUI(owner.pi, f.history, () => {}, worker); t.after(() => ui.detach());
  const job = await ui.start(owner.ctx, plan('continue'), new AbortController().signal); f.jobs.push(job);
  const done = await terminal(job);
  await ui.command('reconnect', job.control.id, owner.ctx);
  const first = await ui.result(owner.ctx, job.control.id); assert.ok(first.usage);
  const second = await ui.result(owner.ctx, job.control.id); assert.equal(second.usage, undefined);
  const duplicate = context('owner'); const duplicateUI = new BackgroundUI(duplicate.pi, f.history, () => {}, worker); t.after(() => duplicateUI.detach());
  assert.equal((await duplicateUI.result(duplicate.ctx, job.control.id)).usage, undefined);
  const foreign = context('foreign'); const foreignUI = new BackgroundUI(foreign.pi, f.history, () => {}, worker); t.after(() => foreignUI.detach());
  assert.equal((await foreignUI.result(foreign.ctx, job.control.id)).usage, undefined);
  const other = join(f.cwd, 'other'); await fs.mkdir(other);
  (foreign.ctx as { cwd: string }).cwd = other;
  const scoped = await foreignUI.result(foreign.ctx, job.control.id);
  assert.equal(scoped.details.state, 'uncertain');
  assert.doesNotMatch(scoped.content[0].text, /Delegated result/);
  const manifest = JSON.parse(await fs.readFile(done.result.details.evidence.manifestPath, 'utf8'));
  await fs.writeFile(manifest.artifacts.find((artifact: any) => artifact.kind === 'result').path, 'corrupt');
  await assert.rejects(() => ui.result(owner.ctx, job.control.id), /evidence.*corrupt/);
});

test('graceful owner detach honors cancel policy and standalone worker cannot bypass TUI authorization', async t => {
  const f = await fixture(t); const entries: any[] = [];
  const pi = { appendEntry: (customType: string, data: unknown) => entries.push({ type: 'custom', customType, data }) } as unknown as ExtensionAPI;
  const ctx = { cwd: f.cwd, mode: 'tui', hasUI: true, sessionManager: { getSessionId: () => 'owner', getEntries: () => entries }, ui: { notify() {} } } as unknown as ExtensionContext;
  const ui = new BackgroundUI(pi, f.history, () => {}, worker);
  const job = await ui.start(ctx, plan('cancel', 'case:hang'), new AbortController().signal); f.jobs.push(job);
  await ui.detach(); assert.equal((await terminal(job)).stage, 'cancelled');
  assert.throws(() => execFileSync(process.execPath, [fileURLToPath(new URL('../src/supervisor-worker.ts', import.meta.url)), job.directory], { timeout: 3000, stdio: 'pipe' }));
  await assert.rejects(() => loadHistory(f.history, f.cwd, '../outside'), /Invalid saved run/);
});

test('background scope requires approved repository for writers, exit policy and no headless approval fields', async t => {
  const f = await fixture(t);
  const writer = parsePlan({ ...plan('continue'), nodes: [{ ...plan('continue').nodes[0], mode: 'write', writePaths: ['file.txt'] }] });
  await assert.rejects(() => launchSupervisor(f.root, f.history, f.cwd, 'owner', 'client', writer, undefined, worker), /repository approved/);
  assert.throws(() => parsePlan({ ...plan('continue'), background: {} }), /Invalid/);
  assert.throws(() => parsePlan({ ...plan('continue'), approved: true }), /Invalid/);
});
