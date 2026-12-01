import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { syncDirectory, privateBytes } from './storage.ts';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { launchSupervisor, listJobs, request, readJSON, isLive, type ApprovedScope, type Job } from './supervisor.ts';
import type { WorkflowPlan } from './plan.ts';
import type { RunRecord } from './dashboard.ts';
import { safeText } from './dashboard.ts';
import { digest } from './evidence.ts';
import { loadHistory } from './history.ts';

export class BackgroundUI {
  private root: string;
  private historyRoot: string;
  private pi: ExtensionAPI;
  private replace: (id: string, records: RunRecord[]) => void;
  private ctx?: ExtensionContext;
  private binding?: string;
  private client = randomUUID();
  private jobs = new Map<string, Job>();
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;
  private ready: Promise<void> = Promise.resolve();
  private workerFile?: string;
  private restored = new Map<string, RunRecord[]>();
  constructor(pi: ExtensionAPI, historyRoot: string, replace: (id: string, records: RunRecord[]) => void, workerFile?: string) {
    this.pi = pi; this.historyRoot = historyRoot; this.root = join(historyRoot, 'supervisors'); this.replace = replace; this.workerFile = workerFile;
  }
  async bind(ctx: ExtensionContext): Promise<void> {
    const binding = `${ctx.sessionManager.getSessionId()}\0${ctx.cwd}`;
    if (this.binding !== undefined && this.binding !== binding) await this.detach();
    if (this.polling) await this.ready;
    this.binding = binding;
    this.ctx = ctx; this.restored.clear(); await this.poll();
  }
  async start(ctx: ExtensionContext, plan: WorkflowPlan, signal: AbortSignal, scope: ApprovedScope = {}): Promise<Job> {
    await this.bind(ctx);
    signal.throwIfAborted();
    const client = this.client;
    const job = await launchSupervisor(this.root, this.historyRoot, ctx.cwd, ctx.sessionManager.getSessionId(), client, plan, signal, this.workerFile, scope);
    if (this.ctx !== ctx || client !== this.client) {
      if (plan.background!.onExit === 'cancel') { try { await request(job, ctx.sessionManager.getSessionId(), client, 'cancel'); } catch { /* Owner lease enforces cancel after an ambiguous disconnect. */ } }
      return job;
    }
    this.jobs.set(job.control.id, job);
    try { await this.poll(); } catch { /* Launch is acknowledged: a UI/refresh failure must not cause another execution. */ }
    this.watch(); return job;
  }
  private watch(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.poll().catch(error => { try { this.ctx?.ui.notify(safeText(String(error)), 'warning'); } catch { /* Detached UI is best-effort, never another start. */ } }); }, 1000);
    this.timer.unref();
  }
  async poll(): Promise<void> {
    if (this.polling) return this.ready;
    if (!this.ctx) return;
    let settled!: () => void;
    this.ready = new Promise<void>(resolve => { settled = resolve; });
    this.polling = true; const ctx = this.ctx; const client = this.client;
    try {
      let jobs: Job[];
      try { jobs = await listJobs(this.root, ctx.cwd); }
      catch (error) { jobs = [...this.jobs.values()]; if (ctx.hasUI) ctx.ui.notify(safeText(`Supervisor registry unavailable: ${String(error)}`), 'warning'); }
      for (const known of this.jobs.values()) if (isLive(known.state?.stage) && !jobs.some(job => job.control.id === known.control.id)) jobs.push(known);
      await Promise.all(jobs.map(async job => {
        try {
          if (isLive(job.state?.stage)) {
            job.state = await request(job, ctx.sessionManager.getSessionId(), client, 'status'); job.reachable = true;
            if (job.state.session === ctx.sessionManager.getSessionId() && job.state.client === client) job.state = await request(job, ctx.sessionManager.getSessionId(), client, 'heartbeat');
          }
        } catch { job.reachable = false; }
        if (ctx !== this.ctx || client !== this.client) return;
        const state = job.state;
        if (!state) { this.jobs.set(job.control.id, job); return; }
        const unfinished = isLive(state.stage);
        let rows = state.records;
        if (!unfinished && state.runId) {
          let saved = this.restored.get(job.control.id);
          if (!saved) {
            const history = await loadHistory(this.historyRoot, ctx.cwd, state.runId);
            saved = history.runs.find(records => records[0]?.runId === state.runId);
            if (saved && ctx === this.ctx && client === this.client) this.restored.set(job.control.id, saved);
            else { state.error = 'Saved result evidence could not be validated; inspect history warnings.'; if (ctx.hasUI) ctx.ui.notify(safeText(state.error), 'warning'); }
          }
          rows = saved ?? state.records.map(record => ({ ...record, status: 'uncertain' as const, error: state.error }));
        }
        const records = rows.map(record => ({ ...record, activity: `[${state.stage}] ${record.activity}`, supervisorId: job.control.id, verification: record.recovery ? record.verification : state.verification, budget: state.budget, ...(unfinished && !job.reachable && record.finishedAt === undefined ? { status: 'uncertain' as const, finishedAt: Date.now(), activity: 'Supervisor inaccesible: no se conoce el resultado; no se relanza ni se mata por PID.' } : {}) }));
        if (ctx !== this.ctx || client !== this.client) return;
        this.jobs.set(job.control.id, job);
        this.replace(job.control.id, records);
        if (state.stage === 'awaiting_revision' && state.revision && state.session === ctx.sessionManager.getSessionId()) {
          const challenge = state.revision.id;
          const seen = ctx.sessionManager.getEntries?.().some(entry => entry.type === 'custom' && entry.customType === 'workflow-revision-notice' && (entry.data as any)?.challenge === challenge);
          if (!seen) { this.pi.appendEntry?.('workflow-revision-notice', { id: job.control.id, challenge }); if (ctx.hasUI) ctx.ui.notify(`Revisión pendiente: /workflow revise ${job.control.id}. No se aprueba al reconectar.`, 'info'); }
        }
        if (!unfinished && state.session === ctx.sessionManager.getSessionId()) {
          const seen = ctx.sessionManager.getEntries?.().some(entry => entry.type === 'custom' && entry.customType === 'workflow-background-notice' && (entry.data as any)?.id === job.control.id);
          if (!seen) { this.pi.appendEntry?.('workflow-background-notice', { id: job.control.id, runId: state.runId, state: state.stage }); if (ctx.hasUI) ctx.ui.notify(safeText(`${job.control.id}: ${state.stage}. /workflow inspect ${job.control.id}; workflow_result recupera el resultado.`), state.stage === 'completed' ? 'info' : 'warning'); }
        }
      }));
      if (ctx !== this.ctx || client !== this.client) return;
      const retained = new Set(jobs.map(job => job.control.id));
      for (const id of this.jobs.keys()) if (!retained.has(id)) { this.jobs.delete(id); this.restored.delete(id); }
      if (jobs.some(job => isLive(job.state?.stage))) this.watch();
      else { clearInterval(this.timer); this.timer = undefined; }
    } finally { this.polling = false; settled(); }
  }
  async command(action: string, id: string | undefined, ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== 'tui' || !ctx.hasUI) throw new Error('Supervisor controls require Pi TUI.');
    await this.bind(ctx);
    if (action === 'list') { ctx.ui.notify([...this.jobs.values()].map(job => `${job.control.id}: ${!job.reachable && isLive(job.state?.stage) ? 'incierto; último estado ' : ''}${job.state?.stage ?? 'unknown'}${job.reachable ? ' (conectado)' : ''}`).join('\n') || 'Sin runs en segundo plano en este proyecto.', 'info'); return; }
    const job = this.jobs.get(id ?? ''); if (!job) throw new Error('Unknown supervisor in this project; use /workflow list.');
    if (['reconnect', 'cancel', 'review', 'revise'].includes(action) && job.state && !isLive(job.state.stage)) { ctx.ui.notify(`${job.control.id}: ${job.state.stage}; resultado guardado, sin reactivar ni cancelar procesos. Usa workflow_result.`, 'info'); return; }
    if (['reconnect', 'cancel', 'review', 'revise'].includes(action)) {
      let status = await request(job, ctx.sessionManager.getSessionId(), this.client, 'status');
      if (status.session !== ctx.sessionManager.getSessionId() || status.client !== this.client) {
        if (!await ctx.ui.confirm('¿Adoptar el control de este run sin relanzarlo?', safeText(`${job.control.id}\nProyecto: ${job.control.cwd}\nSesión propietaria: ${status.session}\nNueva sesión: ${ctx.sessionManager.getSessionId()}`))) return;
        job.state = status = await request(job, ctx.sessionManager.getSessionId(), this.client, 'adopt', { generation: status.generation });
      }
      if (action === 'revise') {
        const challenge = status.revision;
        if (status.stage !== 'awaiting_revision' || !challenge || challenge.proposal.kind !== 'revision') throw new Error('No pending DAG revision; reconnect does not approve or restart it.');
        const proposal = challenge.proposal;
        const version = proposal.revision.version;
        if (!/^run-\d{13}-[a-f0-9-]{36}$/.test(proposal.runId) || !Number.isInteger(version) || version < 2 || version > 4) throw new Error('Invalid revision identity/version.');
        const artifactId = proposal.artifactRef.split('@')[0]!;
        if (!new RegExp(`^revision-v${version}-[a-z][a-z0-9-]{0,31}-proposal$`).test(artifactId)) throw new Error('Invalid revision proposal artifact ID.');
        const path = join(job.control.historyRoot, digest(job.control.cwd), proposal.runId, `${artifactId}.json`);
        if (proposal.artifactPath !== path) throw new Error('Revision artifact outside the approved run.');
        const bytes = await privateBytes(path, 1048576);
        const binding = digest(JSON.stringify({ proposal, instance: job.control.instance, session: status.session, client: status.client, generation: status.generation }));
        if (challenge.binding !== binding || proposal.artifactRef !== `${artifactId}@${digest(bytes)}` || JSON.stringify(JSON.parse(bytes.toString())) !== JSON.stringify(proposal.revision)) throw new Error('Revision proposal/hash changed; not approved.');
        const revision = proposal.revision;
        const accepted = await ctx.ui.confirm(`¿Aprobar plan v${version} en segundo plano y sus etapas/correcciones?`, safeText(`Job: ${job.control.id}\nHash padre: ${revision.parentHash}\nHash nuevo: ${revision.hash}\nCambios: ${revision.changed.join(', ')}\nInvalidación transitiva: ${revision.invalidated.join(', ')}\nResultados conservados: ${revision.retained.join(', ')}\nAgentes restantes: ${revision.remainingAgents}\nNo reinicia ni amplía presupuesto, deadline global, modelo, roles o paths. NO aprueba publicación del parche.\n\n${JSON.stringify(revision.plan, null, 2)}`));
        await request(job, ctx.sessionManager.getSessionId(), this.client, 'revision', { decision: { id: challenge.id, binding: challenge.binding, generation: challenge.generation, accepted: accepted === true } });
      }
      if (action === 'review') {
        const challenge = status.publication;
        if (status.stage !== 'awaiting_publication' || !challenge) throw new Error('No pending patch approval; reconnect does not restart work.');
        const proposal = challenge.proposal;
        if (!/^run-\d{13}-[a-f0-9-]{36}$/.test(proposal.runId) || !Number.isSafeInteger(proposal.diffBytes) || proposal.diffBytes < 1 || proposal.diffBytes > 16777216) throw new Error('Invalid publication evidence identity/size.');
        const directory = join(job.control.historyRoot, digest(job.control.cwd), proposal.runId);
        if (proposal.diffPath !== join(directory, 'diff.patch') || proposal.evidencePath !== join(directory, 'publication-evidence.json')) throw new Error('Publication evidence is outside the approved run.');
        const binding = digest(JSON.stringify({ proposal, instance: job.control.instance, session: status.session, client: status.client, generation: status.generation }));
        const bytes = await privateBytes(proposal.diffPath, proposal.diffBytes);
        const proof = await privateBytes(proposal.evidencePath, 1048576);
        if (challenge.binding !== binding || digest(bytes) !== proposal.diffSha256 || bytes.length !== proposal.diffBytes || proposal.evidenceRef !== `publication-evidence@${digest(proof)}`) throw new Error('Publication evidence/binding changed; not approved.');
        const accepted = await ctx.ui.confirm('¿Guardar este parche en segundo plano para integración MANUAL?', safeText(`Job: ${job.control.id}\n${JSON.stringify(proposal, null, 2)}\n\n${bytes.toString('utf8')}\n\nNO se integra en tu rama. Sin tests/review satisfactorios sigue SIN VERIFICACIÓN FUNCIONAL.`));
        await request(job, ctx.sessionManager.getSessionId(), this.client, 'publication', { decision: { id: challenge.id, binding: challenge.binding, generation: challenge.generation, accepted: accepted === true } });
      }
      if (action === 'cancel') {
        if (!await ctx.ui.confirm('¿Cancelar este workflow en segundo plano?', job.control.id)) return;
        await request(job, ctx.sessionManager.getSessionId(), this.client, 'cancel');
      }
      await this.poll();
    } else if (action !== 'inspect') throw new Error('Use /workflow list|inspect|reconnect|cancel|review|revise [job-id].');
    ctx.ui.notify(safeText(JSON.stringify({ id: job.control.id, reachable: job.reachable, stage: !job.reachable && isLive(job.state?.stage) ? 'uncertain' : job.state?.stage, lastSavedState: job.state?.stage, runId: job.state?.runId, budget: job.state?.budget, error: job.state?.error }, null, 2)), 'info');
  }
  async cancelSelected(id: string): Promise<void> {
    const ctx = this.ctx, job = this.jobs.get(id); if (!ctx || !job) return;
    try {
      const status = await request(job, ctx.sessionManager.getSessionId(), this.client, 'status');
      if (status.session !== ctx.sessionManager.getSessionId() || status.client !== this.client) { ctx.ui.notify('Run de otra instancia: usa /workflow reconnect para adoptar control explícitamente.', 'warning'); return; }
      await request(job, ctx.sessionManager.getSessionId(), this.client, 'cancel'); await this.poll();
    } catch (error) { ctx.ui.notify(safeText(String(error)), 'error'); }
  }
  async result(ctx: ExtensionContext, id: string): Promise<any> {
    await this.bind(ctx); const job = this.jobs.get(id);
    if (!job?.state?.result || isLive(job.state.stage)) return { content: [{ type: 'text', text: 'Run not finished/available; inspect /workflow list. No execution or retry performed.' }], details: { supervisorId: id, state: !job?.reachable && isLive(job?.state?.stage) ? 'uncertain' : job?.state?.stage ?? 'unknown', usageComplete: false, error: job?.state?.error } };
    const saved = job.state.runId ? await loadHistory(this.historyRoot, ctx.cwd, job.state.runId) : undefined;
    const records = saved?.runs.find(rows => rows[0]?.runId === job.state!.runId);
    if (!records?.length || records[0]!.evidencePath !== job.state.result.details?.evidence?.manifestPath) throw new Error('Background result evidence is incomplete, corrupt or unavailable; no usage claimed, no replay.');
    const { usage, ...result } = job.state.result;
    const delivered = ctx.sessionManager.getEntries?.().some(entry => entry.type === 'custom' && entry.customType === 'workflow-background-usage' && (entry.data as any)?.id === id);
    let claim = !!usage && job.control.session === ctx.sessionManager.getSessionId() && !delivered;
    if (claim) {
      let file;
      try { file = await fs.open(join(job.directory, 'usage-receipt.json'), 'wx', 0o600); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') claim = false; else throw error; }
      if (file) {
        try { await file.writeFile(JSON.stringify({ version: 1, id, runId: job.state.runId, session: job.control.session, usageHash: digest(JSON.stringify(usage)) })); await file.sync(); } finally { await file.close(); }
        await syncDirectory(job.directory);
        // Claim before delivery: a crash can undercount native stats, never silently duplicate them.
        this.pi.appendEntry('workflow-background-usage', { id, runId: job.state.runId });
      }
    }
    return { ...result, details: { ...result.details, supervisorId: id, recovery: records[0]!.recovery, usageAccounting: claim ? 'claimed_once' : 'stored_only' }, ...(claim ? { usage } : {}) };
  }
  async detach(): Promise<void> {
    clearInterval(this.timer); this.timer = undefined;
    const ctx = this.ctx, client = this.client, session = this.binding?.split('\0')[0];
    const jobs = [...this.jobs.values()]; this.jobs.clear(); this.restored.clear();
    this.ctx = undefined; this.binding = undefined; this.client = randomUUID();
    if (!ctx) return;
    await Promise.all(jobs.map(async job => {
      try {
        const approval = await readJSON(join(job.directory, 'approval.json'));
        if (digest(JSON.stringify(approval)) !== job.control.approvalHash) throw new Error('Approved exit policy changed; no cancellation sent.');
        if (approval.plan.background.onExit === 'cancel' && job.state && job.state.session === session && job.state.client === client) await request(job, session!, client, 'cancel');
      } catch { /* An authenticated cancel lease expires if its owner disappears. Never kill by cached PID. */ }
    }));
  }
}
