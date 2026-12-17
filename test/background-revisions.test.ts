import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { parsePlan } from '../src/plan.ts';
import { BackgroundUI } from '../src/background-ui.ts';
import { mockDialog } from './fixtures/dialog.ts';
import { readState, request, type Job } from '../src/supervisor.ts';
import { loadHistory } from '../src/history.ts';

const worker = fileURLToPath(new URL('./fixtures/supervisor-worker.ts', import.meta.url));
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function wait(job: Job, stage?: string, version?: number) {
  for (let n = 0; n < 120; n++) {
    const state = await readState(job);
    if (stage ? state.stage === stage && (!version || state.revision?.proposal.revision.version === version) : ['completed', 'failed', 'cancelled'].includes(state.stage)) return state;
    await pause(75);
  }
  throw new Error('Expected remote revision state not reached.');
}
async function fixture(t: TestContext, cycles = 1, seconds = 30) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'pi-bg-revisions-')); const cwd = join(directory, 'project'); await fs.mkdir(cwd);
  const history = join(directory, 'history');
  const input = parsePlan({ title: 'Remote dynamic DAG', provider: 'test', model: 'selected-model', defaultEffort: 'low', concurrency: 1, background: { onExit: 'continue' }, maxRevisions: cycles, limits: { maxAgents: 6, maxDurationSeconds: seconds }, nodes: [
    { id: 'planner', title: 'Planner', task: cycles === 2 ? 'Two revision task' : 'One revision task', expectedResult: 'Patch JSON.', dependsOn: [], mode: 'plan' },
    { id: 'final', title: 'Final', task: 'Initial final', expectedResult: 'Text.', dependsOn: ['planner'] },
  ] });
  const clients: BackgroundUI[] = []; let job: Job;
  const client = (session: string, confirm: (title: string) => Promise<boolean> = async () => true) => {
    const entries: any[] = [];
    const pi = { appendEntry: (customType: string, data: unknown) => entries.push({ type: 'custom', customType, data }) } as unknown as ExtensionAPI;
    const ctx = { cwd, mode: 'tui', hasUI: true, sessionManager: { getSessionId: () => session, getEntries: () => entries }, ui: { confirm, custom: mockDialog(title => confirm(title)) } } as unknown as ExtensionContext;
    const ui = new BackgroundUI(pi, history, () => {}, worker); clients.push(ui); return { ui, ctx };
  };
  t.after(async () => {
    for (const ui of clients) await ui.detach();
    if (job) { try { const state = await readState(job); await request(job, state.session, state.client, 'cancel'); } catch {} try { await wait(job); } catch {} }
    await fs.rm(directory, { recursive: true, force: true });
  });
  const owner = client('owner');
  job = await owner.ui.start(owner.ctx, input, new AbortController().signal);
  return { ...owner, directory, cwd, history, job, client };
}

test('two remote revisions survive detach/adoption, use fresh decisions and one cumulative execution', async t => {
  const f = await fixture(t, 2); const first = await wait(f.job, 'awaiting_revision', 2);
  assert.equal(first.budget?.launched, 1); await f.ui.detach();
  const next = f.client('new-owner'); await next.ui.command('reconnect', f.job.control.id, next.ctx);
  const adopted = await readState(f.job); assert.equal(adopted.stage, 'awaiting_revision'); assert.notEqual(adopted.revision!.id, first.revision!.id);
  assert.equal(adopted.budget?.launched, 1);
  await next.ui.command('revise', f.job.control.id, next.ctx);
  const second = await wait(f.job, 'awaiting_revision', 3); assert.equal(second.budget?.launched, 2);
  await next.ui.command('revise', f.job.control.id, next.ctx);
  const done = await wait(f.job); assert.equal(done.stage, 'completed'); assert.equal(done.result.details.planVersion, 3); assert.equal(done.result.details.budget.launched, 4);
  const saved = await loadHistory(f.history, f.cwd, done.runId); assert.deepEqual(saved.warnings, []);
  assert.equal(saved.runs[0]!.filter(record => record.nodeId === 'planner').length, 1);
  assert.equal(saved.runs[0]!.filter(record => record.nodeId === 'planner2').length, 1);
});

test('remote rejection never applies v2 or launches its proposed stages', async t => {
  const f = await fixture(t); await wait(f.job, 'awaiting_revision');
  const no = f.client('rejector', async title => !title.startsWith('Aprobar plan'));
  await no.ui.command('revise', f.job.control.id, no.ctx);
  const done = await wait(f.job); assert.equal(done.result.details.planVersion, 1); assert.equal(done.result.details.budget.launched, 1); assert.equal(done.result.isError, true);
});

test('remote revision waiting does not pause or reset the execution deadline', async t => {
  const f = await fixture(t, 1, 2); await wait(f.job, 'awaiting_revision');
  const done = await wait(f.job); assert.equal(done.stage, 'cancelled'); assert.equal(done.result.details.state, 'budget_exceeded'); assert.equal(done.result.details.budget.launched, 1);
});

test('stale owner/nonce and publication action cannot authorize a DAG revision', async t => {
  const f = await fixture(t); const first = await wait(f.job, 'awaiting_revision');
  await assert.rejects(() => request(f.job, first.session, first.client, 'publication', { decision: { ...first.revision!, accepted: true } }), /Stale/);
  const adopted = await request(f.job, 'next', 'next-client', 'adopt', { generation: first.generation });
  await assert.rejects(() => request(f.job, 'next', 'next-client', 'revision', { decision: { ...first.revision!, accepted: true } }), /Stale/);
  await assert.rejects(() => request(f.job, first.session, first.client, 'revision', { decision: { ...adopted.revision!, accepted: true } }), /adopt/);
  await request(f.job, 'next', 'next-client', 'revision', { decision: { ...adopted.revision!, accepted: false } });
  const done = await wait(f.job); assert.equal(done.result.details.budget.launched, 1);
});

test('proposal artifact changed during the remote dialog cannot be applied', async t => {
  const f = await fixture(t); const pending = await wait(f.job, 'awaiting_revision');
  const malicious = f.client('editor', async title => { if (title.startsWith('Aprobar plan')) await fs.writeFile(pending.revision!.proposal.artifactPath, 'changed'); return true; });
  await malicious.ui.command('revise', f.job.control.id, malicious.ctx);
  const done = await wait(f.job); assert.notEqual(done.stage, 'completed'); assert.equal(done.budget?.launched, 1); assert.match(done.error ?? '', /Evidence/);
});
