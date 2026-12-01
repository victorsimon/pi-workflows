import { createServer } from 'node:net';
import * as fs from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ModelRuntime, ModelRegistry, type ExtensionAPI, type ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import workflows from './index.ts';
import { runAgent } from './agent.ts';
import { parsePlan } from './plan.ts';
import { digest } from './evidence.ts';
import { runtime } from './history.ts';
import { readJSON, saveState, IPC_LIMIT, type Control, type SupervisorState } from './supervisor.ts';
import { privateDirectory } from './storage.ts';
import type { RunRecord } from './dashboard.ts';
import { BudgetExceededError } from './budget.ts';
import { PublicationGate } from './publication.ts';
import type { RevisionApproval } from './revisions.ts';
import { inspectRepository, validateWriteScope } from './workspace.ts';
import { CheckRunner, type PinnedCheck } from './checks.ts';

export async function serveSupervisor(options: { delegate?: typeof runAgent; registry?: ExtensionToolContext['modelRegistry']; leaseMs?: number } = {}): Promise<void> {
  if (!process.send || !process.connected) throw new Error('Supervisor requires a private parent IPC authorization; standalone/headless start is not allowed.');
  const directory = process.argv[2]!;
  await privateDirectory(directory);
  const control = await readJSON(join(directory, 'control.json')) as Control;
  const approval = await readJSON(join(directory, 'approval.json'));
  if (control.cwd !== await fs.realpath(process.cwd()) || !/^\/tmp\/piwf-[A-Za-z0-9]{6}\/socket$/.test(control.endpoint) || !Number.isFinite(control.approvedAt) || control.runtime !== runtime || approval.runtime !== runtime || control.approvalHash !== digest(JSON.stringify(approval))) throw new Error('Supervisor code/approval changed before authorization.');
  const plan = parsePlan(approval.plan);
  if (!plan.background) throw new Error('Background execution requires the approved lifecycle policy.');
  const controller = new AbortController();
  const state: SupervisorState = { id: control.id, instance: control.instance, controlHash: digest(JSON.stringify(control)), generation: 0, session: control.session, client: control.client, stage: 'starting', records: [] };
  let latest: RunRecord[] = [];
  let lastHeartbeat = performance.now();
  let authorized = false, executing = false;
  let writes = Promise.resolve();
  let actions = Promise.resolve();
  const gate = new PublicationGate();
  let revisionGate: PublicationGate<RevisionApproval> | undefined;
  let runner: CheckRunner | undefined;
  const snapshot = () => {
    state.records = latest.map(({ verification: _verification, budget: _budget, ...record }) => ({ ...record, result: record.result?.slice(0, 1024) }));
    state.publication = gate.pending;
    state.revision = revisionGate?.pending;
    state.verification = latest[0]?.verification; state.budget = latest[0]?.budget; state.runId = latest[0]?.runId;
    return structuredClone(state);
  };
  const persist = () => { const frozen = snapshot(); writes = writes.then(() => saveState(directory, frozen)); return writes; };
  const server = createServer({ allowHalfOpen: true }, socket => {
    let bytes = Buffer.alloc(0), handled = false;
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('error', () => {});
    socket.on('data', chunk => {
      if (handled) return;
      bytes = Buffer.concat([bytes, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      if (bytes.length > IPC_LIMIT) { socket.destroy(); return; }
      if (!bytes.includes(10)) return;
      handled = true;
      actions = actions.catch(() => {}).then(async () => {
        try {
          const message = JSON.parse(bytes.subarray(0, bytes.indexOf(10)).toString('utf8'));
          if (message.version !== 1 || message.id !== control.id || message.instance !== control.instance || message.cwd !== control.cwd || message.token !== control.token || message.approvalHash !== control.approvalHash || typeof message.session !== 'string' || !message.session.length || message.session.length > 256 || typeof message.client !== 'string' || !message.client.length || message.client.length > 256) throw new Error('Supervisor authentication/scope mismatch.');
          if (message.action === 'adopt') {
            if (gate.consumed) throw new Error('Publication decision already committed; inspect finalization instead of adopting.');
            if (message.generation !== state.generation) throw new Error('Supervisor ownership changed; confirm adoption again.');
            state.session = message.session; state.client = message.client; state.generation++; lastHeartbeat = performance.now();
            const owner = { instance: control.instance, session: state.session, client: state.client, generation: state.generation };
            gate.rotate(owner); revisionGate?.rotate(owner);
            await persist(); if (gate.pending) gate.ready = true; if (revisionGate?.pending) revisionGate.ready = true;
          } else if (message.action === 'heartbeat' || message.action === 'cancel' || message.action === 'publication' || message.action === 'revision') {
            if (message.session !== state.session || message.client !== state.client) throw new Error('Reconnect and explicitly adopt control before modifying this run.');
            if (message.action === 'heartbeat') lastHeartbeat = performance.now();
            else if (message.action === 'revision') {
              if (!revisionGate || state.stage !== 'awaiting_revision') throw new Error('No pending DAG revision; publication cannot authorize a revision.');
              const current = revisionGate;
              await writes; // An exposed challenge may still be finishing its durable commit; do not retry a decision.
              if (current !== revisionGate) throw new Error('Stale revision challenge; review again.');
              await current.decide(directory, message.decision); state.stage = 'running'; await persist();
            }
            else if (message.action === 'publication') { await writes; await gate.decide(directory, message.decision); state.stage = 'running'; await persist(); }
            else if (gate.consumed) throw new Error('Publication decision already committed; inspect finalization, cancellation cannot revoke it.');
            else controller.abort(new Error('Background workflow cancelled by its authenticated owner.'));
          } else if (message.action !== 'status') throw new Error('Unknown supervisor action; execution cannot be started by socket.');
          socket.end(JSON.stringify({ state: snapshot() }) + '\n');
        } catch (error) { socket.end(JSON.stringify({ error: String(error).slice(0, 8000) }) + '\n'); }
      });
    });
  });
  await privateDirectory(dirname(control.endpoint));
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(control.endpoint, resolve); });
  await fs.chmod(control.endpoint, 0o600);
  const stamp = { instance: control.instance, runtime, approvalHash: control.approvalHash, controlHash: digest(JSON.stringify(control)) };
  const stop = () => { if (!gate.consumed) controller.abort(new Error('Supervisor received shutdown signal.')); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  let timer: ReturnType<typeof setInterval> | undefined;
  let unarmed: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await persist();
    await new Promise<void>((resolve, reject) => {
      unarmed = setTimeout(() => reject(new Error('Supervisor authorization expired; no nodes launched.')), 15000);
      const onAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', onAbort, { once: true });
      process.on('message', (message: any) => {
        if (message?.type === 'abort') { stop(); return; }
        if (authorized || message?.type !== 'authorize') return;
        if (message.token !== control.token || message.approvalHash !== control.approvalHash) { reject(new Error('Invalid parent authorization.')); return; }
        authorized = true; clearTimeout(unarmed); controller.signal.removeEventListener('abort', onAbort); resolve();
      });
      process.once('disconnect', () => { if (!authorized) reject(new Error('Parent disconnected before authorization.')); });
      process.send!({ type: 'ready', ...stamp });
    });
    controller.signal.throwIfAborted();
    if (executing) throw new Error('Supervisor execution has already started.');
    executing = true; state.stage = 'running';
    deadline = setTimeout(() => controller.abort(new BudgetExceededError('Background workflow duration budget exceeded, including supervisor/model preparation.')), Math.max(0, control.approvedAt + plan.limits!.maxDurationSeconds! * 1000 - Date.now()));
    await persist();
    process.send!({ type: 'started', ...stamp }, () => {});
    timer = setInterval(() => {
      if (!gate.consumed && plan.background!.onExit === 'cancel' && performance.now() - lastHeartbeat > (options.leaseMs ?? 30000)) controller.abort(new Error('Owner heartbeat expired; approved onExit=cancel policy.'));
      void persist().catch(error => controller.abort(new Error(`Supervisor persistence failed: ${String(error)}`)));
    }, 1000);
    const registry = options.registry ?? new ModelRegistry(await ModelRuntime.create({ allowModelNetwork: false, signal: controller.signal }));
    const writers = plan.nodes.filter(node => node.mode === 'write');
    const repository = writers.length ? await inspectRepository(control.cwd, controller.signal) : undefined;
    if (writers.length) {
      if (!approval.repository || repository!.root !== approval.repository.root || repository!.base !== approval.repository.base || digest(JSON.stringify(repository)) !== approval.repository.sha256) throw new Error('Repository/base changed since TUI approval; no nodes launched.');
      await validateWriteScope(repository!, writers.flatMap(node => node.writePaths!), controller.signal);
    }
    if (plan.checks) {
      const pinned = approval.pinnedChecks as PinnedCheck[] | undefined;
      if (!pinned || pinned.length !== plan.checks.length || plan.checks.some(spec => !pinned.some(check => check.id === spec.id && check.image === spec.image && JSON.stringify(check.argv) === JSON.stringify(spec.argv) && check.timeoutSeconds === (spec.timeoutSeconds ?? 30)))) throw new Error('Pinned checks differ from approved plan.');
      const normalized = pinned.map(check => ({ ...check, image: check.imageId }));
      runner = await CheckRunner.prepare(normalized, controller.signal);
      if (JSON.stringify(runner.checks) !== JSON.stringify(normalized)) throw new Error('Check image/configuration changed since approval.');
    }
    let graph: any;
    workflows({ registerTool(definition: any) { if (definition.name === 'workflow_run') graph = definition; }, registerCommand() {}, registerShortcut() {}, on() {} } as unknown as ExtensionAPI, options.delegate ?? runAgent, control.historyRoot, { approved: plan, repository, runner, document: approval.document, onRecords(records) { latest = records; }, async revision(proposal, signal) {
      if (revisionGate || gate.pending || gate.consumed) throw new Error('Another decision is pending or publication has started.');
      const current = new PublicationGate<RevisionApproval>(`${proposal.artifactRef.split('@')[0]}-decision.json`);
      revisionGate = current;
      const response = current.wait(proposal, { instance: control.instance, session: state.session, client: state.client, generation: state.generation }, signal);
      void response.catch(() => {});
      // Unlike final patch publication, DAG review never pauses the execution deadline.
      state.stage = 'awaiting_revision';
      try { await persist(); current.ready = true; return await response; }
      catch (error) { controller.abort(error); throw error; }
      finally { if (revisionGate === current) revisionGate = undefined; }
    }, async publication(proposal, signal) {
      clearTimeout(deadline);
      const response = gate.wait(proposal, { instance: control.instance, session: state.session, client: state.client, generation: state.generation }, signal);
      // Handle cancellation even if persisting the challenge fails before awaiting its response.
      void response.catch(() => {});
      state.stage = 'awaiting_publication';
      try { await persist(); gate.ready = true; return await response; }
      catch (error) { controller.abort(error); throw error; }
    } });
    const ctx = { cwd: control.cwd, mode: 'rpc', hasUI: false, model: registry.find(plan.provider, plan.model), modelRegistry: registry, sessionManager: { getSessionId: () => control.session }, isProjectTrusted: () => !!repository, ui: {} } as unknown as ExtensionToolContext;
    state.result = await graph.execute(control.id, plan, controller.signal, undefined, ctx);
    state.stage = controller.signal.aborted ? 'cancelled' : state.result.isError ? 'failed' : 'completed';
  } catch (error) { state.stage = controller.signal.aborted ? 'cancelled' : 'failed'; state.error = String(error).slice(0, 8000); }
  finally {
    clearTimeout(unarmed); clearTimeout(deadline); clearInterval(timer);
    try { await runner?.dispose(); await persist(); await writes; }
    finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(dirname(control.endpoint), { recursive: true, force: true });
      process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop);
      if (process.connected) process.disconnect?.();
    }
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  serveSupervisor().catch(error => { process.send?.({ type: 'error', error: String(error).slice(0, 8000) }, () => { if (process.connected) process.disconnect?.(); }); process.exitCode = 1; });
}
