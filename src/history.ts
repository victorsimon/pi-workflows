import { constants, openSync, writeFileSync, fsyncSync, closeSync, readdirSync, readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { privateDirectory, syncDirectory, atomicJSON, privateBytes } from './storage.ts';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION, truncateHead } from '@earendil-works/pi-coding-agent';
import { digest, type Artifact } from './evidence.ts';
import { RevisionBook, type PlanRevision } from './revisions.ts';
import { parsePlan, nodeModel, type WorkflowPlan } from './plan.ts';
import { inspectRepository, type Repository } from './workspace.ts';
import type { RunRecord, RunStatus } from './dashboard.ts';
import type { UsageSnapshot } from './usage.ts';
import type { BudgetSnapshot, Limits } from './budget.ts';

const source = dirname(fileURLToPath(import.meta.url));
// Capture loaded-source identity once, not a later version edited during a run.
export const runtime = digest(JSON.stringify([VERSION, process.version, ...readdirSync(source).filter(name => name.endsWith('.ts')).sort().map(name => [name, digest(readFileSync(join(source, name)))])]));
const META_LIMIT = 1024 * 1024;
const runName = /^run-\d{13}-[a-f0-9-]{36}$/;
type Fingerprint = { hash?: string; reason?: string; changed?: boolean };
type Identity = { version: 1; id: string; cwd: string; sessionId: string; createdAt: number; runtime: string; initial: Fingerprint; configuration: { plan: WorkflowPlan; repository?: { root: string; base: string }; pinnedChecks?: unknown } };
export type HistorySnapshot = { stage: string; report: { nodes: RunRecord[]; [key: string]: unknown }; artifacts: Artifact[] };

async function json(path: string, allowReplaced = false): Promise<any> { return JSON.parse((await privateBytes(path, META_LIMIT, allowReplaced)).toString('utf8')); }
async function canonical(cwd: string): Promise<string> { return fs.realpath(cwd).catch(() => resolve(cwd)); }
export async function projectFingerprint(cwd: string, repository?: Repository): Promise<Fingerprint> {
  try {
    const repo = repository ?? await inspectRepository(cwd);
    return { hash: digest(JSON.stringify({ root: repo.root, base: repo.base, entries: repo.entries })) };
  } catch (error) { return { reason: 'Cannot establish a clean supported Git snapshot; freshness is unknown.', changed: /requires (?:a clean|an unchanged)/.test(String(error)) }; }
}
export class RunHistory {
  readonly directory: string;
  readonly identity: Identity;
  private queue: Promise<void> = Promise.resolve();
  private error?: unknown;
  private journalBytes = 0;
  private journalFull = false;
  private committed = false;
  private constructor(directory: string, identity: Identity) { this.directory = directory; this.identity = identity; }
  static async start(root: string, cwd: string, sessionId: string, configuration: Identity['configuration'], repository?: Repository): Promise<RunHistory> {
    root = resolve(root);
    cwd = await canonical(cwd);
    await privateDirectory(root);
    const project = join(root, digest(cwd)); await privateDirectory(project);
    const createdAt = Date.now(); const id = `run-${createdAt}-${randomUUID()}`;
    const directory = join(project, id); await fs.mkdir(directory, { mode: 0o700 });
    const identity: Identity = { version: 1, id, cwd, sessionId, createdAt, runtime, initial: await projectFingerprint(cwd, repository), configuration };
    await atomicJSON(join(directory, 'identity.json'), identity);
    await syncDirectory(project); await syncDirectory(root); await syncDirectory(dirname(root));
    return new RunHistory(directory, identity);
  }
  event(nodeId: string, event: unknown): void {
    if (this.error || this.journalFull || this.committed) return;
    try {
      let text = JSON.stringify({ at: Date.now(), nodeId, event });
      if (Buffer.byteLength(text) > 8192) text = JSON.stringify({ at: Date.now(), nodeId, truncated: true });
      if (this.journalBytes + Buffer.byteLength(text) + 1 > META_LIMIT - 128) { text = JSON.stringify({ at: Date.now(), truncated: true, reason: 'Journal reached 1 MiB.' }); this.journalFull = true; }
      const fd = openSync(join(this.directory, 'journal.jsonl'), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(fd, text + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
      this.journalBytes += Buffer.byteLength(text) + 1;
    } catch (error) { this.error = error; }
  }
  checkpoint(snapshot: HistorySnapshot): Promise<void> {
    // Freeze before queuing: parallel nodes cannot serialize a later mutable state.
    const frozen = structuredClone(snapshot);
    this.queue = this.queue.then(async () => {
      if (this.error) throw this.error;
      if (this.committed) throw new Error('History already committed.');
      await atomicJSON(join(this.directory, 'checkpoint.json'), frozen);
    });
    return this.queue;
  }
  async commit(manifestSha256: string): Promise<void> {
    await this.queue;
    if (this.error) throw this.error;
    if (this.committed) throw new Error('History already committed.');
    const identitySha256 = digest(await privateBytes(join(this.directory, 'identity.json'), META_LIMIT));
    const bytes = await privateBytes(join(this.directory, 'manifest.json'), META_LIMIT);
    if (digest(bytes) !== manifestSha256) throw new Error('Manifest changed before history commit.');
    let journalSha256: string | undefined;
    try { journalSha256 = digest(await privateBytes(join(this.directory, 'journal.jsonl'), META_LIMIT)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await atomicJSON(join(this.directory, 'commit.json'), { version: 1, id: this.identity.id, identitySha256, manifestSha256, journalSha256 });
    this.committed = true;
  }
}

function usage(value: any): UsageSnapshot | undefined {
  if (!value || typeof value.final !== 'boolean' || !value.tokens || !['input', 'output', 'cacheRead', 'cacheWrite', 'total'].every(key => Number.isFinite(value.tokens[key]) && value.tokens[key] >= 0) || (value.cost !== undefined && (!Number.isFinite(value.cost) || value.cost < 0))) return undefined;
  return { tokens: { input: value.tokens.input, output: value.tokens.output, cacheRead: value.tokens.cacheRead, cacheWrite: value.tokens.cacheWrite, total: value.tokens.total }, cost: value.cost, final: value.final };
}
const statuses = new Set<RunStatus>(['completed', 'failed', 'cancelled', 'timed_out', 'unverified', 'budget_exceeded', 'pending', 'blocked', 'starting', 'running', 'cleaning', 'cancelling', 'validating', 'awaiting_review']);
const text = (value: unknown, max = 8000) => typeof value === 'string' ? value.slice(0, max) : undefined;

/** Restore facts only. Never schedules, publishes, cleans up or reports usage to Pi. */
export async function loadHistory(root: string, cwd: string, selectedId?: string): Promise<{ runs: RunRecord[][]; warnings: string[] }> {
  if (selectedId !== undefined && !runName.test(selectedId)) throw new Error('Invalid saved run ID.');
  root = resolve(root);
  cwd = await canonical(cwd);
  const project = join(root, digest(cwd));
  const output: { runs: RunRecord[][]; warnings: string[] } = { runs: [], warnings: [] };
  try { await fs.lstat(project); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return output; throw error; }
  await privateDirectory(root); await privateDirectory(project);
  const names = await fs.readdir(project);
  if (names.length > 10_000) throw new Error('History exceeds 10000 directories; archive old runs manually.');
  const current = await projectFingerprint(cwd);
  for (const name of names.filter(name => runName.test(name) && (selectedId === undefined || name === selectedId)).sort().slice(-50)) {
    const directory = join(project, name);
    try {
      const stat = await fs.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) throw new Error('Unsafe history directory.');
      const identityBytes = await privateBytes(join(directory, 'identity.json'), META_LIMIT);
      const identity = JSON.parse(identityBytes.toString()) as Identity;
      if (identity.version !== 1 || identity.id !== name || identity.cwd !== cwd || !Number.isFinite(identity.createdAt) || typeof identity.runtime !== 'string' || !/^[a-f0-9]{64}$/.test(identity.runtime) || !identity.initial || (identity.initial.hash !== undefined && (typeof identity.initial.hash !== 'string' || !/^[a-f0-9]{64}$/.test(identity.initial.hash))) || !identity.configuration) throw new Error('Unknown/invalid history identity.');
      let plan = parsePlan(identity.configuration.plan);
      let confirmed = false; let report: any; let artifacts: Artifact[] = [];
      let seal: any;
      try { seal = await json(join(directory, 'commit.json')); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (seal !== undefined) {
        const manifestBytes = await privateBytes(join(directory, 'manifest.json'), META_LIMIT);
        if (seal.version !== 1 || seal.id !== name || seal.identitySha256 !== digest(identityBytes) || seal.manifestSha256 !== digest(manifestBytes)) throw new Error('History commit hashes do not match.');
        if (seal.journalSha256 !== undefined && seal.journalSha256 !== digest(await privateBytes(join(directory, 'journal.jsonl'), META_LIMIT))) throw new Error('History journal changed.');
        const manifest = JSON.parse(manifestBytes.toString());
        if (manifest.version !== 1 || manifest.complete !== true) throw new Error('Incomplete history manifest.');
        report = manifest.report; artifacts = manifest.artifacts; confirmed = true;
      } else {
        try { const checkpoint = await json(join(directory, 'checkpoint.json'), true); report = checkpoint.report; artifacts = checkpoint.artifacts; }
        catch (failure) { if ((failure as NodeJS.ErrnoException).code !== 'ENOENT') throw failure; report = { nodes: [] }; }
      }
      if (!report || !Array.isArray(report.nodes) || report.nodes.length > (plan.maxRevisions ? 64 : 16) || !Array.isArray(artifacts) || artifacts.length > 128) throw new Error('Invalid history report/catalog.');
      let retained = 0; const ids = new Set<string>();
      for (const artifact of artifacts) {
        if (typeof artifact.id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(artifact.id) || ids.has(artifact.id) || typeof artifact.path !== 'string' || dirname(artifact.path) !== directory || !new RegExp(`^${artifact.id}\\.(txt|json|patch)$`).test(basename(artifact.path)) || !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 0 || typeof artifact.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(artifact.sha256) || artifact.ref !== `${artifact.id}@${artifact.sha256}`) throw new Error('Invalid history artifact.');
        retained += artifact.bytes; ids.add(artifact.id);
        if (retained > 2 * plan.limits!.maxResultBytesTotal! + 8 * META_LIMIT) throw new Error('History artifact quota exceeded.');
        const bytes = await privateBytes(artifact.path, artifact.bytes);
        if (bytes.length !== artifact.bytes || digest(bytes) !== artifact.sha256) throw new Error('History artifact changed.');
      }
      const versions = new Map<number, WorkflowPlan>([[1, plan]]);
      if (plan.maxRevisions && report.planVersion !== undefined) {
        if (!Number.isInteger(report.planVersion) || report.planVersion < 1 || report.planVersion > plan.maxRevisions + 1) throw new Error('Invalid saved plan version.');
        let parent = ''; const initial = new RevisionBook(plan).versions[0]!;
        for (let version = 1; version <= report.planVersion; version++) {
          const artifact = artifacts.find(item => item.id === `plan-v${version}`);
          if (!artifact) throw new Error('Saved revision is missing.');
          const saved = JSON.parse((await privateBytes(artifact.path, artifact.bytes)).toString()) as PlanRevision;
          const { hash, ...body } = saved;
          if (saved.version !== version || saved.parentHash !== parent || digest(JSON.stringify(body)) !== hash || (version === 1 && hash !== initial.hash)) throw new Error('Saved plan revision chain changed.');
          const next = parsePlan(saved.plan);
          if (JSON.stringify({ ...next, nodes: [] }) !== JSON.stringify({ ...plan, nodes: [] })) throw new Error('Saved revision changed its approved execution envelope.');
          versions.set(version, next); parent = hash;
        }
        if (report.planHash !== parent) throw new Error('Final plan hash differs from committed revision.');
        plan = versions.get(report.planVersion)!;
      }
      const stale = identity.runtime !== runtime || !!(identity.initial.hash && (current.changed || (current.hash && identity.initial.hash !== current.hash)));
      const freshness = stale ? 'stale' : identity.initial.hash && current.hash ? 'current' : 'unknown';
      const recovery = `${confirmed ? 'Confirmed saved run' : 'Incomplete run: interrupted or active in another process; not supervised here'}. Freshness: ${freshness}. No operations replayed.`;
      const b = report.budget;
      const budget: BudgetSnapshot | undefined = b && ['launched', 'retainedBytes', 'observedTokens'].every(key => Number.isSafeInteger(b[key]) && b[key] >= 0) && b.launched <= 16 && typeof b.usageComplete === 'boolean' && (b.reportedCost === undefined || (Number.isFinite(b.reportedCost) && b.reportedCost >= 0)) ? { limits: plan.limits as Limits, launched: b.launched, retainedBytes: b.retainedBytes, observedTokens: b.observedTokens, reportedCost: b.reportedCost, usageComplete: confirmed && b.usageComplete, reason: text(b.reason) } : undefined;
      const records: RunRecord[] = [];
      const attempts = plan.maxRevisions && report.nodes.length ? report.nodes : plan.nodes.map(node => report.nodes.find((item: any) => item && item.nodeId === node.id) ?? { nodeId: node.id, ...(plan.maxRevisions ? { planVersion: 1, attemptId: `${node.id}-v1` } : {}) });
      for (const saved of attempts) {
        const version = plan.maxRevisions ? saved.planVersion : 1;
        const node = versions.get(version)?.nodes.find(item => item.id === saved.nodeId);
        if (!node || (plan.maxRevisions && saved.attemptId !== `${node.id}-v${version}`)) throw new Error('Saved attempt has an unknown definition/version.');
        const assigned = nodeModel(versions.get(version)!, node);
        const artifact = artifacts.find(item => item.id === `node-${saved.attemptId ?? node.id}-result`);
        if (saved.inputsRef !== undefined) {
          const inputArtifact = artifacts.find(item => item.ref === saved.inputsRef && item.id === `node-${saved.attemptId ?? node.id}-inputs`);
          if (!inputArtifact) throw new Error('Missing input-delivery evidence.');
          const delivered = JSON.parse((await privateBytes(inputArtifact.path, inputArtifact.bytes)).toString());
          const prompt = artifacts.find(item => item.ref === delivered.taskMessageRef && item.id === `node-${saved.attemptId ?? node.id}-prompt`);
          if (delivered.version !== 1 || !prompt || prompt.sha256 !== delivered.taskMessageSha256 || prompt.bytes !== delivered.taskMessageBytes || !Array.isArray(delivered.inputs) || typeof delivered.complete !== 'boolean' || saved.inputComplete !== delivered.complete) throw new Error('Invalid input-delivery/prompt binding.');
          for (const input of delivered.inputs) if (!artifacts.some(item => item.ref === input.ref && item.path === input.path && item.sha256 === input.sha256 && item.bytes === input.bytes)) throw new Error('Input-delivery evidence has an unknown source/version.');
          if (confirmed && saved.status === 'completed' && !delivered.complete) throw new Error('Completed node has incomplete input delivery.');
        }
        const accepted = confirmed || ((node.mode ?? 'read') === 'read' && saved.status === 'completed' && saved.contractValidated === true && artifact && saved.resultRef === artifact.ref);
        let status: RunStatus = accepted && statuses.has(saved.status) ? saved.status : node.mode === 'write' ? 'uncertain' : 'interrupted';
        if (confirmed && !['completed', 'failed', 'cancelled', 'timed_out', 'unverified', 'budget_exceeded', 'blocked'].includes(status)) throw new Error('Committed run contains unfinished nodes.');
        if (stale && (status === 'completed' || status === 'unverified')) status = 'stale';
        const v = report.verification;
        const verification = v && ['not_requested', 'unverified', 'passed', 'failed'].includes(v.status) && typeof v.reason === 'string' && typeof v.scope === 'string' ? { status: v.status as 'not_requested' | 'unverified' | 'passed' | 'failed', reason: v.reason.slice(0, 8000), scope: v.scope.slice(0, 8000) } : undefined;
        if (verification && (!confirmed || freshness !== 'current') && verification.status === 'passed') { verification.status = 'unverified'; verification.reason = recovery; }
        records.push({ id: `${name}/${saved.attemptId ?? node.id}`, workflowId: name, runId: name, nodeId: node.id, attemptId: saved.attemptId, planVersion: saved.planVersion, validity: saved.validity === 'invalidated' ? 'invalidated' : undefined, title: node.title, dependsOn: node.dependsOn, mode: node.mode ?? 'read', writePaths: node.writePaths, ...assigned, reasoning: node.reasoning, effectiveEffort: saved.effectiveEffort === assigned.effort ? saved.effectiveEffort : undefined, status, startedAt: Number.isFinite(saved.startedAt) ? saved.startedAt : identity.createdAt, finishedAt: Number.isFinite(saved.finishedAt) ? saved.finishedAt : identity.createdAt, activity: recovery, recovery, budget, usage: usage(saved.usage), error: text(saved.error), evidencePath: join(directory, confirmed ? 'manifest.json' : 'identity.json'), verification, inputsRef: saved.inputsRef, inputComplete: saved.inputComplete === true ? true : saved.inputComplete === false ? false : undefined, resultRef: accepted && artifact ? artifact.ref : undefined, fullOutputPath: accepted && artifact ? artifact.path : undefined, result: accepted && artifact ? truncateHead((await privateBytes(artifact.path, artifact.bytes)).toString('utf8')).content : undefined, workspace: text(saved.workspace, 4096), integrationWorkspace: text(saved.integrationWorkspace, 4096), patchPath: confirmed && report.patch?.state === 'ready_for_manual_integration' && artifacts.some(artifact => artifact.id === 'diff' && artifact.path === report.patch.path && artifact.sha256 === report.patch.sha256) ? text(report.patch.path, 4096) : undefined });
      }
      output.runs.push(records);
    } catch (error) { output.warnings.push(`${name}: ${String(error).slice(0, 1000)} — not restored; no operations replayed.`); }
  }
  return output;
}
