import { fork } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from './evidence.ts';
import { runtime } from './history.ts';
import { atomicJSON, atomicBytes, privateBytes, privateDirectory, syncDirectory } from './storage.ts';
import { parsePlan, type WorkflowPlan } from './plan.ts';
import type { RunRecord } from './dashboard.ts';
import type { BudgetSnapshot } from './budget.ts';
import type { Verification } from './contracts.ts';
import type { PublicationChallenge } from './publication.ts';
import type { RevisionApproval } from './revisions.ts';
import type { PinnedCheck } from './checks.ts';
import type { ProposalDocument } from './proposal-document.ts';
export type ApprovedScope = { repository?: { root: string; base: string; sha256: string }; pinnedChecks?: PinnedCheck[]; document?: ProposalDocument };

export const IPC_LIMIT = 2 * 1024 * 1024;
export const isLive = (stage?: string) => stage === undefined || ['starting', 'running', 'awaiting_publication', 'awaiting_revision'].includes(stage);
export const JOB_ID = /^job-[a-f0-9-]{36}$/;
export type Control = { version: 1; id: string; instance: string; cwd: string; session: string; client: string; token: string; endpoint: string; approvalHash: string; runtime: string; historyRoot: string; approvedAt: number };
export type SupervisorState = { id: string; instance: string; controlHash: string; generation: number; session: string; client: string; stage: 'starting' | 'running' | 'awaiting_publication' | 'awaiting_revision' | 'completed' | 'failed' | 'cancelled'; records: RunRecord[]; verification?: Verification; budget?: BudgetSnapshot; result?: any; error?: string; runId?: string; publication?: PublicationChallenge; revision?: PublicationChallenge<RevisionApproval> };
export type Job = { directory: string; control: Control; state?: SupervisorState; reachable: boolean };
export const canonical = (cwd: string) => fs.realpath(cwd);
export const jobRoot = async (root: string, cwd: string) => join(resolve(root), digest(await canonical(cwd)));
export async function readJSON(path: string, max = 1024 * 1024): Promise<any> { return JSON.parse((await privateBytes(path, max)).toString('utf8')); }
export async function saveState(directory: string, state: SupervisorState): Promise<void> {
  const json = JSON.stringify(state);
  await atomicBytes(join(directory, 'state.json'), JSON.stringify({ sha256: digest(json), state }), IPC_LIMIT);
}
export async function readState(job: Job): Promise<SupervisorState> {
  // An open snapshot may be atomically replaced (nlink=0); artifacts/control files remain strictly immutable.
  const saved = JSON.parse((await privateBytes(join(job.directory, 'state.json'), IPC_LIMIT, true)).toString('utf8'));
  if (!saved?.state || saved.sha256 !== digest(JSON.stringify(saved.state))) throw new Error('Supervisor snapshot changed.');
  validateState(saved.state, job.control);
  return saved.state;
}
export function validateState(value: any, control: Control): asserts value is SupervisorState {
  if (!value || value.id !== control.id || value.instance !== control.instance || value.controlHash !== digest(JSON.stringify(control)) || !['starting', 'running', 'awaiting_publication', 'awaiting_revision', 'completed', 'failed', 'cancelled'].includes(value.stage) || !Array.isArray(value.records) || value.records.length > 64 || typeof value.session !== 'string' || typeof value.client !== 'string' || !Number.isSafeInteger(value.generation)) throw new Error('Invalid supervisor identity/state.');
  for (const record of value.records) if (!record || typeof record.id !== 'string' || typeof record.provider !== 'string' || typeof record.model !== 'string' || typeof record.activity !== 'string' || !Number.isFinite(record.startedAt)) throw new Error('Invalid supervisor record.');
}
export async function request(job: Job, session: string, client: string, action: string, extra: Record<string, unknown> = {}): Promise<SupervisorState> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(job.control.endpoint);
    let bytes = Buffer.alloc(0), settled = false;
    const finish = (error?: Error, state?: SupervisorState) => { if (settled) return; settled = true; socket.destroy(); error ? reject(error) : resolve(state!); };
    socket.setTimeout(3000, () => finish(new Error('Supervisor IPC timed out; execution outcome is unknown.')));
    socket.once('error', error => finish(error));
    socket.once('connect', () => socket.end(JSON.stringify({ version: 1, id: job.control.id, instance: job.control.instance, cwd: job.control.cwd, token: job.control.token, approvalHash: job.control.approvalHash, session, client, action, ...extra }) + '\n'));
    socket.on('data', chunk => {
      bytes = Buffer.concat([bytes, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      if (bytes.length > IPC_LIMIT) return finish(new Error('Supervisor IPC response exceeds limit.'));
      if (!bytes.includes(10)) return;
      try { const response = JSON.parse(bytes.subarray(0, bytes.indexOf(10)).toString('utf8')); if (response.error) throw new Error(String(response.error).slice(0, 8000)); validateState(response.state, job.control); finish(undefined, response.state); }
      catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    });
    socket.once('close', () => { if (!settled) finish(new Error('Supervisor IPC closed without a response; no retry/start performed.')); });
  });
}
export async function listJobs(root: string, cwd: string): Promise<Job[]> {
  const project = await jobRoot(root, cwd);
  let names: string[];
  try { names = await fs.readdir(project); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  await privateDirectory(root); await privateDirectory(project);
  if (names.length > 10000) throw new Error('Too many supervisor records; archive old jobs manually.');
  const jobs: Job[] = [];
  const newest = await Promise.all(names.filter(name => JOB_ID.test(name)).map(async id => ({ id, at: (await fs.lstat(join(project, id))).mtimeMs })));
  for (const { id } of newest.sort((a, b) => a.at - b.at).slice(-50)) {
    const directory = join(project, id); await privateDirectory(directory);
    const control = await readJSON(join(directory, 'control.json')) as Control;
    if (control.version !== 1 || control.id !== id || control.cwd !== await canonical(cwd) || !/^[a-f0-9]{64}$/.test(control.token) || typeof control.endpoint !== 'string' || !/^\/tmp\/piwf-[A-Za-z0-9]{6}\/socket$/.test(control.endpoint) || typeof control.instance !== 'string') throw new Error('Invalid supervisor control record.');
    const job: Job = { directory, control, reachable: false };
    try { job.state = await readState(job); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    jobs.push(job);
  }
  return jobs.slice(-50);
}

/** Only the host calls this after TUI approval. No socket command can start a run. */
export async function launchSupervisor(root: string, historyRoot: string, cwd: string, session: string, client: string, approved: WorkflowPlan, signal?: AbortSignal, workerFile = fileURLToPath(new URL('./supervisor-worker.ts', import.meta.url)), scope: ApprovedScope = {}): Promise<Job> {
  if (process.platform === 'win32') throw new Error('Background supervision requires POSIX Unix sockets.');
  signal?.throwIfAborted(); const plan = parsePlan(approved);
  if (!plan.background) throw new Error('Supervisor requires an explicitly approved background plan.');
  if (plan.nodes.some(node => node.mode === 'write') && !scope.repository) throw new Error('Background writer requires the exact repository approved by the TUI.');
  if ((plan.checks?.length ?? 0) !== (scope.pinnedChecks?.length ?? 0)) throw new Error('Background checks require approved pinned images.');
  cwd = await canonical(cwd);
  const project = await jobRoot(root, cwd); await privateDirectory(root); await privateDirectory(project);
  const id = `job-${randomUUID()}`; const directory = join(project, id); await fs.mkdir(directory, { mode: 0o700 });
  const socketDirectory = await fs.mkdtemp('/tmp/piwf-');
  const approval = { plan, runtime, ...scope };
  const control: Control = { version: 1, id, instance: randomUUID(), cwd, session, client, token: randomBytes(32).toString('hex'), endpoint: join(socketDirectory, 'socket'), approvalHash: digest(JSON.stringify(approval)), runtime, historyRoot: resolve(historyRoot), approvedAt: Date.now() };
  await atomicJSON(join(directory, 'approval.json'), approval); await atomicJSON(join(directory, 'control.json'), control); await syncDirectory(project); await syncDirectory(root); await syncDirectory(dirname(resolve(root)));
  signal?.throwIfAborted();
  // shortcut: native TS entrypoint needs Node >=22.19 outside node_modules; compile JS before npm packaging.
  const child = fork(workerFile, [directory], { cwd, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [] });
  const job: Job = { directory, control, reachable: false };
  try {
    await new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = (error?: Error) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort', aborted); error ? reject(error) : resolve(); };
      const aborted = () => { child.send?.({ type: 'abort' }, () => {}); finish(new Error(`Background launch cancelled/uncertain: ${id}. Inspect it; do not relaunch automatically.`)); };
      const timer = setTimeout(() => finish(new Error(`Background handshake uncertain: ${id}. Inspect it; no retry performed.`)), 15000);
      child.once('error', error => finish(error)); child.once('exit', () => finish(new Error(`Supervisor exited during launch: ${id}.`)));
      child.on('message', (message: any) => {
        if (message?.type === 'error') return finish(new Error(String(message.error).slice(0, 8000)));
        if (message?.instance !== control.instance || message?.runtime !== runtime || message?.approvalHash !== control.approvalHash || message?.controlHash !== digest(JSON.stringify(control))) return finish(new Error('Supervisor handshake mismatch; not authorized.'));
        if (message.type === 'ready') {
          if (signal?.aborted) return aborted();
          child.send({ type: 'authorize', token: control.token, approvalHash: control.approvalHash }, error => { if (error) finish(error); });
        } else if (message.type === 'started') finish();
      });
      signal?.addEventListener('abort', aborted, { once: true }); if (signal?.aborted) aborted();
    });
    job.reachable = true;
    return job;
  } finally { if (child.connected) child.disconnect(); child.unref(); }
}
