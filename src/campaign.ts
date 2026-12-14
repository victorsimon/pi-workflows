import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { Type, type Static, type TSchema } from 'typebox';
import { Compile } from 'typebox/compile';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { digest } from './evidence.ts';
import { runtime } from './history.ts';
import { savedRun } from './benchmark.ts';
import { privateBytes, privateDirectory, syncDirectory } from './storage.ts';
import { inspectRepository, validateWritePaths, repositoryBranch, campaignCommitEvidence } from './workspace.ts';
import { showWorkflowText, workflowDecision } from './dialog.ts';

const ID = /^campaign-\d{13}-[a-f0-9-]{36}$/;
const MAX_FORM_BYTES = 256 * 1024;
const sha = Type.String({ pattern: '^(?:[a-f0-9]{40}|[a-f0-9]{64})$' });
const hash = Type.String({ pattern: '^[a-f0-9]{64}$' });
const text = (max = 2000) => Type.String({ minLength: 1, maxLength: max });
const object = <T extends Record<string, TSchema>>(properties: T) => Type.Object(properties, { additionalProperties: false });
const paths = Type.Array(text(256), { minItems: 1, maxItems: 8, uniqueItems: true });
const check = object({ id: text(80), passed: Type.Literal(true), result: text(4000) });
const checks = Type.Array(check, { minItems: 1, maxItems: 32 });
const repeated = Type.Tuple([checks, checks]);
export const CampaignSpec = object({
  intent: text(4000), forgeRepository: Type.String({ pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' }),
  targetBranch: Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9_./-]*$' }),
  allowedPaths: paths, acceptancePaths: Type.Array(text(256), { maxItems: 8, uniqueItems: true }),
  requiredChecks: Type.Array(text(80), { minItems: 1, maxItems: 32, uniqueItems: true }),
  deadline: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
});
export const OpenIteration = object({ topic: text(400), purpose: text(), files: paths, entryChecks: checks });
export const LinkIteration = object({ candidateChecks: repeated });
export const CloseIteration = object({
  prUrl: text(500), head: sha, merge: sha, ciUrl: text(500), workflow: text(200), checkedOutCommit: sha,
  ciSucceeded: Type.Literal(true), acceptanceChecks: repeated,
});
export const StopCampaign = object({ reason: text(), outcome: Type.Union([Type.Literal('cancelled'), Type.Literal('failed'), Type.Literal('uncertain')]) });
const reasonSchema = object({ reason: text() });
type Spec = Static<typeof CampaignSpec>;
type Open = Static<typeof OpenIteration>;
type Link = Static<typeof LinkIteration>;
type Close = Static<typeof CloseIteration>;
const authorizationSchema = object({
  version: Type.Literal(1), mode: Type.Literal('assisted'), id: Type.String({ pattern: ID.source }),
  cwd: text(4096), root: text(4096), startBase: sha, runtime: hash, session: text(256), createdAt: Type.Integer(),
  maxIterations: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }), spec: CampaignSpec,
});
type Authorization = Static<typeof authorizationSchema>;
const proofSchema = object({ runId: Type.String({ pattern: /^run-\d{13}-[a-f0-9-]{36}$/.source }), manifestSha256: hash, patchSha256: hash, snapshotHash: hash });
type Proof = Static<typeof proofSchema>;
const eventSchema = Type.Union([
  object({ kind: Type.Literal('open'), human: OpenIteration, localBase: sha }),
  object({ kind: Type.Literal('link'), human: LinkIteration, hostProof: proofSchema }),
  object({ kind: Type.Literal('close'), human: CloseIteration, localAccepted: sha }),
  object({ kind: Type.Literal('finish'), human: reasonSchema }),
  object({ kind: Type.Literal('stop'), human: StopCampaign }),
]);
type Event = Static<typeof eventSchema>;
const entrySchema = object({ seq: Type.Integer({ minimum: 1 }), previous: hash, at: Type.Integer(), session: text(256), event: eventSchema, hash });
type Entry = Static<typeof entrySchema>;
function sealEntry(body: Omit<Entry, 'hash'>): Entry {
  return parse(entrySchema, { ...body, hash: digest(JSON.stringify(body)) });
}
type Current = { openedAt: number; open: Open; proof?: Proof };
export type CampaignState = {
  authorization: Authorization; entries: Entry[]; hash: string; expectedBase: string; closed: number; current?: Current;
  status: 'active' | 'completed' | 'completed_early' | 'stopped' | 'expired' | 'controller_changed';
};
const safe = (value: unknown): void => {
  if (typeof value === 'string' && (!value.trim() || !value.isWellFormed() || /[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u.test(value))) throw new Error('Unsafe campaign text.');
  if (Array.isArray(value)) value.forEach(safe);
  else if (value && typeof value === 'object') Object.values(value).forEach(safe);
};
function parse<T extends TSchema>(schema: T, value: unknown): Static<T> {
  if (!Compile(schema).Check(value)) throw new Error('Invalid campaign data; fields are exact and attestations must explicitly pass.');
  safe(value); return structuredClone(value) as Static<T>;
}
function verifyChecks(spec: Spec, value: Static<typeof checks>): string {
  if (value.length !== spec.requiredChecks.length || new Set(value.map(c => c.id)).size !== value.length || value.some(c => !spec.requiredChecks.includes(c.id))) throw new Error('Every declared check must be attested exactly once.');
  return JSON.stringify([...value].sort((a, b) => a.id.localeCompare(b.id)));
}
function verifyRepeated(spec: Spec, value: Static<typeof repeated>): void {
  if (verifyChecks(spec, value[0]) !== verifyChecks(spec, value[1])) throw new Error('Repeated check results differ.');
}
function httpsUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) throw new Error('Expected a credential-free HTTPS evidence URL.');
  return url;
}
function apply(state: CampaignState, entry: Entry): void {
  if (state.status !== 'active') throw new Error('Campaign is terminal; no replay or resume.');
  const { event } = entry, spec = state.authorization.spec;
  if (event.kind === 'open') {
    if (state.current || state.closed >= state.authorization.maxIterations || event.localBase !== state.expectedBase) throw new Error('Previous iteration must close on the expected base before opening another.');
    validateWritePaths(event.human.files);
    if (event.human.files.some(p => !spec.allowedPaths.includes(p))) throw new Error('Topic exceeds campaign scope.');
    verifyChecks(spec, event.human.entryChecks);
    state.current = { openedAt: entry.at, open: event.human };
  } else if (event.kind === 'link') {
    if (!state.current || state.current.proof || state.entries.some(e => e.event.kind === 'link' && e.event.hostProof.runId === event.hostProof.runId)) throw new Error('Link requires an open unlinked iteration and an unused run.');
    verifyRepeated(spec, event.human.candidateChecks);
    state.current.proof = event.hostProof;
  } else if (event.kind === 'close') {
    if (!state.current?.proof || event.localAccepted === state.expectedBase) throw new Error('Close requires a linked verified run and a new accepted commit.');
    const pr = httpsUrl(event.human.prUrl), ci = httpsUrl(event.human.ciUrl);
    const prefix = `/${spec.forgeRepository}/`;
    if (pr.hostname !== 'github.com' || !new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}pull/[1-9][0-9]*$`).test(pr.pathname) || ci.hostname !== 'github.com' || !ci.pathname.startsWith(prefix + 'actions/runs/') || !/^[1-9][0-9]*$/.test(ci.pathname.slice((prefix + 'actions/runs/').length))) throw new Error('PR/CI URLs must identify the declared GitHub repository.');
    if (event.human.checkedOutCommit !== event.human.merge) throw new Error('CI must attest its actual merge checkout, not a pull_request_target head SHA.');
    verifyRepeated(spec, event.human.acceptanceChecks);
    state.expectedBase = event.localAccepted; state.closed++; state.current = undefined;
    if (state.closed === state.authorization.maxIterations) state.status = 'completed';
  } else if (event.kind === 'finish') {
    if (state.current) throw new Error('Cannot finish early with an open iteration; stop it instead.');
    state.status = 'completed_early';
  } else state.status = 'stopped';
  state.entries.push(entry); state.hash = entry.hash;
}
async function writeOnce(path: string, value: unknown): Promise<void> {
  const bytes = JSON.stringify(value);
  if (Buffer.byteLength(bytes) > MAX_FORM_BYTES) throw new Error('Campaign entry is too large.');
  const temporary = join(dirname(path), `.pending-${randomUUID()}`);
  try {
    const file = await fs.open(temporary, 'wx', 0o600);
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    // Publish complete bytes exclusively; never overwrite an existing event.
    await fs.link(temporary, path);
    await fs.unlink(temporary);
    await syncDirectory(dirname(path));
  } finally { await fs.rm(temporary, { force: true }); }
}
function validateSpec(spec: Spec): void {
  validateWritePaths(spec.allowedPaths);
  if (spec.acceptancePaths.length) validateWritePaths(spec.acceptancePaths);
  if (spec.acceptancePaths.some(p => !spec.allowedPaths.includes(p))) throw new Error('Acceptance paths exceed scope.');
  if (spec.forgeRepository.split('/').some(p => p === '.' || p === '..')) throw new Error('Invalid forge repository.');
}

/** A local assisted ledger, not an execution or publication authority. */
export class Campaign {
  readonly historyRoot: string;
  readonly directory: string;
  readonly state: CampaignState;
  private constructor(historyRoot: string, directory: string, state: CampaignState) {
    this.historyRoot = historyRoot; this.directory = directory; this.state = state;
  }
  static async project(root: string, cwd: string): Promise<string> {
    root = join(root, 'campaigns'); await privateDirectory(root);
    const project = join(root, digest(await fs.realpath(cwd))); await privateDirectory(project); return project;
  }
  static async create(root: string, cwd: string, session: string, n: number, value: unknown): Promise<Campaign> {
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('N must be a positive safe integer.');
    const spec = parse(CampaignSpec, value), now = Date.now();
    if (spec.deadline <= now) throw new Error('Campaign deadline has passed.');
    validateSpec(spec);
    const repo = await inspectRepository(cwd);
    if (await repositoryBranch(repo.root) !== spec.targetBranch) throw new Error('Check out the declared target branch manually.');
    const project = await Campaign.project(root, cwd), id = `campaign-${now}-${randomUUID()}`;
    const authorization = parse(authorizationSchema, { version: 1, mode: 'assisted', id, cwd: await fs.realpath(cwd), root: repo.root, startBase: repo.base, runtime, session, createdAt: now, maxIterations: n, spec });
    const directory = join(project, id); await fs.mkdir(directory, { mode: 0o700 });
    await writeOnce(join(directory, 'authorization.json'), authorization); await syncDirectory(project);
    return Campaign.load(root, cwd, id);
  }
  static async load(root: string, cwd: string, id: string): Promise<Campaign> {
    if (!ID.test(id)) throw new Error('Invalid campaign ID.');
    const directory = join(await Campaign.project(root, cwd), id);
    await fs.lstat(directory); await privateDirectory(directory);
    const bytes = await privateBytes(join(directory, 'authorization.json'), 256 * 1024);
    const authorization = parse(authorizationSchema, JSON.parse(bytes.toString()));
    if (authorization.id !== id || authorization.cwd !== await fs.realpath(cwd)) throw new Error('Campaign belongs to another project.');
    validateSpec(authorization.spec);
    if (authorization.spec.deadline <= authorization.createdAt) throw new Error('Invalid authorization deadline.');
    const state: CampaignState = { authorization, entries: [], hash: digest(bytes), expectedBase: authorization.startBase, closed: 0, status: 'active' };
    const names = (await fs.readdir(directory)).filter(name => name !== 'authorization.json' && !/^\.pending-[a-f0-9-]{36}$/.test(name)).sort();
    if (names.length > 10_000) throw new Error('Campaign ledger reached its technical limit.');
    for (const [index, name] of names.entries()) {
      if (name !== `event-${String(index + 1).padStart(6, '0')}.json`) throw new Error('Campaign ledger has a gap or unexpected file.');
      const entry = parse(entrySchema, JSON.parse((await privateBytes(join(directory, name), 256 * 1024)).toString()));
      const { hash: entryHash, ...body } = entry;
      if (entryHash !== digest(JSON.stringify(body)) || entry.seq !== index + 1 || entry.previous !== state.hash || entry.at < (state.entries.at(-1)?.at ?? authorization.createdAt) || entry.at > authorization.spec.deadline && entry.event.kind !== 'stop') throw new Error('Campaign ledger chain/order changed.');
      apply(state, entry);
    }
    if (state.status === 'active') {
      if (authorization.runtime !== runtime) state.status = 'controller_changed';
      else if (Date.now() >= authorization.spec.deadline) state.status = 'expired';
    }
    return new Campaign(root, directory, state);
  }
  private async localBase(expected: string): Promise<void> {
    const repo = await inspectRepository(this.state.authorization.cwd);
    if (repo.root !== this.state.authorization.root || repo.base !== expected || await repositoryBranch(repo.root) !== this.state.authorization.spec.targetBranch) throw new Error('Local clean target branch does not match the expected campaign base.');
  }
  private async linkedProof(id: string, requireFresh: boolean): Promise<Proof> {
    const run = await savedRun(this.historyRoot, this.state.authorization.cwd, id), report = run.manifest.report;
    const current = this.state.current;
    const records = run.records.filter(r => r.validity !== 'invalidated');
    const writers = records.filter(r => r.mode === 'write'), reviewer = records.find(r => r.nodeId === report.verification?.reviewer && r.mode === 'review');
    const allowed = current?.open.files ?? [];
    if (!current || run.identity.runtime !== this.state.authorization.runtime || run.identity.createdAt < current.openedAt || run.identity.configuration.repository?.root !== this.state.authorization.root || run.identity.configuration.repository?.base !== this.state.expectedBase || report.state !== 'completed' || report.verification?.status !== 'passed' || report.verification?.review?.verdict !== 'pass' || !reviewer || !writers.length || !writers.every(w => reviewer.dependsOn?.includes(w.nodeId!)) || records.some(r => r.inputComplete !== true || (requireFresh ? r.status !== 'completed' || r.verification?.status !== 'passed' : !['completed','stale'].includes(r.status))) || !report.verification.checks?.length || report.patch?.state !== 'ready_for_manual_integration' || !report.patch.paths?.length || report.patch.paths.some((p: string) => !allowed.includes(p)) || writers.some(w => w.writePaths?.some(p => !allowed.includes(p)))) throw new Error('Link requires a current, sealed, passed writer/check/reviewer run for this topic/base with accepted manual patch publication.');
    if (requireFresh && records.some(r => !r.recovery?.includes('Freshness: current.'))) throw new Error('Run freshness is not current.');
    const pinned = run.identity.configuration.pinnedChecks;
    const results = report.verification.checks;
    if (!Array.isArray(pinned) || results.length !== pinned.length || new Set(results.map((c: any) => c.id)).size !== results.length || results.some((c: any) => c.status !== 'passed' || c.exitCode !== 0 || c.cleanup !== true || c.snapshotHash !== report.verification.snapshotHash || !pinned.some((p: any) => p.id === c.id && p.imageId === c.imageId && JSON.stringify(p.argv) === JSON.stringify(c.argv))) || writers.some(w => w.patchPath !== report.patch.path)) throw new Error('Run lacks complete pinned-check or accepted patch evidence.');
    return parse(proofSchema, { runId: id, manifestSha256: run.manifestSha256, patchSha256: report.patch.sha256, snapshotHash: report.verification.snapshotHash });
  }
  async prepare(kind: 'open' | 'link' | 'close' | 'finish' | 'stop', value: unknown, runId?: string): Promise<Event> {
    const { state } = this;
    if (state.status !== 'active' && !(kind === 'stop' && ['expired','controller_changed'].includes(state.status))) throw new Error('Campaign is stopped, expired or controller changed. No automatic resume.');
    let event: Event;
    if (kind === 'open') {
      await this.localBase(state.expectedBase);
      event = { kind, human: parse(OpenIteration, value), localBase: state.expectedBase };
    } else if (kind === 'link') {
      await this.localBase(state.expectedBase);
      event = { kind, human: parse(LinkIteration, value), hostProof: await this.linkedProof(runId!, true) };
    } else if (kind === 'close') {
      const human = parse(CloseIteration, value), proof = state.current?.proof;
      if (!proof || JSON.stringify(await this.linkedProof(proof.runId, false)) !== JSON.stringify(proof)) throw new Error('Linked evidence changed or is missing.');
      const repo = await inspectRepository(state.authorization.cwd);
      if (repo.root !== state.authorization.root || await repositoryBranch(repo.root) !== state.authorization.spec.targetBranch) throw new Error('Check out the accepted target branch manually.');
      const evidence = await campaignCommitEvidence(repo.root, state.expectedBase, human.head, human.merge, repo.base);
      if (evidence.snapshotHash !== proof.snapshotHash) throw new Error('PR head snapshot differs from the reviewed full snapshot.');
      if (evidence.changedPaths.some(p => !state.current!.open.files.includes(p) && !state.authorization.spec.acceptancePaths.includes(p)) || evidence.acceptancePaths.some(p => !state.authorization.spec.acceptancePaths.includes(p))) throw new Error('Accepted commits exceed the declared topic/acceptance scope.');
      event = { kind, human, localAccepted: repo.base };
    } else if (kind === 'finish') event = { kind, human: parse(reasonSchema, value) };
    else event = { kind, human: parse(StopCampaign, value) };
    const next = structuredClone(state); next.status = 'active';
    apply(next, sealEntry({ seq: state.entries.length + 1, previous: state.hash, at: Math.max(Date.now(), state.entries.at(-1)?.at ?? state.authorization.createdAt), session: 'validation', event }));
    return event;
  }
  async append(event: Event, session: string, current: () => boolean = () => true): Promise<Campaign> {
    const fresh = await Campaign.load(this.historyRoot, this.state.authorization.cwd, this.state.authorization.id);
    if (fresh.state.hash !== this.state.hash) throw new Error('Campaign changed during confirmation; no entry saved.');
    const checked = await fresh.prepare(event.kind, event.human, event.kind === 'link' ? event.hostProof.runId : undefined);
    if (JSON.stringify(checked) !== JSON.stringify(event)) throw new Error('Local facts changed during confirmation; no entry saved.');
    const entry = sealEntry({ seq: fresh.state.entries.length + 1, previous: fresh.state.hash, at: Math.max(Date.now(), fresh.state.entries.at(-1)?.at ?? fresh.state.authorization.createdAt), session, event });
    if (entry.seq > 10_000) throw new Error('Campaign ledger reached its technical limit.');
    if (!current()) throw new Error('Session/project changed; attestation not saved.');
    if (event.kind !== 'stop' && Date.now() >= fresh.state.authorization.spec.deadline) throw new Error('Campaign expired during confirmation.');
    await writeOnce(join(this.directory, `event-${String(entry.seq).padStart(6, '0')}.json`), entry);
    return Campaign.load(this.historyRoot, this.state.authorization.cwd, this.state.authorization.id);
  }
}

const boundary = 'ASSISTED ONLY: run-linked evidence is host-validated locally. Entry/repeated external checks, PR, merge and CI are HUMAN-ATTESTED, NOT FORGE-VERIFIED. No models, Git writes, network requests, approvals or retries are launched by these commands. Existing workflow approvals remain mandatory. Sequencing is per campaign/working directory, not a repository-wide lock; do not count the same work in concurrent campaigns.';
const mutations = ['open', 'link', 'close', 'finish', 'stop'] as const;

async function readForm(cwd: string, path: string): Promise<string> {
  safe(path);
  const file = await fs.open(resolve(cwd, path), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_FORM_BYTES) throw new Error('Campaign form must be a regular file of at most 256 KiB.');
    const bytes = Buffer.alloc(MAX_FORM_BYTES + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > MAX_FORM_BYTES) throw new Error('Campaign form exceeds 256 KiB.');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset));
  } finally { await file.close(); }
}

function formJSON(text: string): unknown {
  try { return JSON.parse(text); }
  catch { throw new Error('Invalid campaign form JSON. Fix the source or omit --from to use the editor.'); }
}

const display = (value: string) => value.replace(/\n/g, '\n    ');
const checkLines = (results: Static<typeof checks>) => results.map(({ id, result }) => `- ${display(id)}: passed — ${display(result)}`);
function eventSummary(event: Event): string {
  switch (event.kind) {
    case 'open': return [`Topic: ${display(event.human.topic)}`, `Purpose: ${display(event.human.purpose)}`, `Paths: ${event.human.files.join(', ')}`, `Local base: ${event.localBase}`, 'Entry checks:', ...checkLines(event.human.entryChecks)].join('\n');
    case 'link': return [`Run: ${event.hostProof.runId}`, `Manifest: ${event.hostProof.manifestSha256}`, `Patch: ${event.hostProof.patchSha256}`, `Snapshot: ${event.hostProof.snapshotHash}`, 'Candidate checks (two matching runs):', ...checkLines(event.human.candidateChecks[0])].join('\n');
    case 'close': return [`PR: ${event.human.prUrl}`, `Head: ${event.human.head}`, `Merge: ${event.human.merge}`, `CI: ${display(event.human.workflow)} passed — ${event.human.ciUrl}`, `CI checkout: ${event.human.checkedOutCommit}`, `Local accepted commit: ${event.localAccepted}`, 'Acceptance checks (two matching runs):', ...checkLines(event.human.acceptanceChecks[0])].join('\n');
    case 'finish': return `Finish early: ${display(event.human.reason)}`;
    case 'stop': return `Stop (${event.human.outcome}): ${display(event.human.reason)}`;
  }
}

export async function campaignCommand(root: string, args: string, ctx: ExtensionContext, current: () => boolean): Promise<void> {
  const flag = /(?:^|\s)--from(?=\s|$)/.exec(args);
  const path = flag ? args.slice(flag.index + flag[0].length).trim() : undefined;
  const [action = 'list', id, runId, ...extra] = (flag ? args.slice(0, flag.index) : args).trim().split(/\s+/).filter(Boolean);
  const mutation = mutations.find(kind => kind === action);
  if (flag && (!path || !(action === 'new' || mutation))) throw new Error('--from requires a file path and a campaign mutation command.');
  if (extra.length) throw new Error('Unexpected campaign arguments.');
  const form = async (title: string, template: unknown) => path === undefined
    ? ctx.ui.editor(title, JSON.stringify(template, null, 2)) : readForm(ctx.cwd, path);
  if (action === 'list') {
    if (id) throw new Error('Usage: /workflow campaign list');
    const project = await Campaign.project(root, ctx.cwd);
    const ids = (await fs.readdir(project)).filter(name => ID.test(name)).sort();
    if (ids.length > 1000) throw new Error('Archive old campaigns before listing more than 1000.');
    const summaries: string[] = [];
    for (const id of ids) {
      try { const { state } = await Campaign.load(root, ctx.cwd, id); summaries.push(`${id}: ${state.status}; ${state.closed}/${state.authorization.maxIterations} closed`); }
      catch { summaries.push(`${id}: unreadable (busy or corrupt); wait for recording to finish, then inspect manually; no replay`); }
    }
    await showWorkflowText(ctx, 'Assisted campaigns · read-only', boundary + '\n' + summaries.join('\n')); return;
  }
  if (action === 'new') {
    if (!id || runId || !/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error('Usage: /workflow campaign new N');
    const edited = await form('Assisted campaign scope · JSON, no credentials', { intent: 'Reference the project intent and substantive topic criteria.', forgeRepository: 'owner/repo', targetBranch: 'main', allowedPaths: ['docs/methodology-draft.md'], acceptancePaths: ['docs/methodology-draft.md'], requiredChecks: ['tests'], deadline: Date.now() + 24 * 60 * 60 * 1000 });
    if (edited === undefined) return;
    const spec = parse(CampaignSpec, formJSON(edited));
    validateSpec(spec);
    if (spec.deadline <= Date.now()) throw new Error('Campaign deadline has passed.');
    const deadline = new Date(spec.deadline);
    const summary = [`Project: ${JSON.stringify(ctx.cwd)}`, `Target: ${spec.forgeRepository} / ${spec.targetBranch}`, `Intent: ${display(spec.intent)}`, `Allowed paths: ${spec.allowedPaths.join(', ')}`, `Acceptance paths: ${spec.acceptancePaths.join(', ') || 'none'}`, `Required checks: ${spec.requiredChecks.map(display).join(', ')}`, `Deadline: ${Number.isNaN(deadline.getTime()) ? spec.deadline : deadline.toISOString()}`].join('\n');
    if (!current()) throw new Error('Session/project changed; campaign not saved.');
    if (!await workflowDecision(ctx, { title: `Create campaign · up to ${id} iterations`, summary: [`Target: ${spec.forgeRepository} / ${spec.targetBranch}`, `Paths: ${spec.allowedPaths.length} · checks: ${spec.requiredChecks.length}`], detail: `${summary}\n\n${boundary}`, yes: 'Yes · create', no: 'Do not create' })) return;
    if (!current()) throw new Error('Session/project changed; campaign not saved.');
    const created = await Campaign.create(root, ctx.cwd, ctx.sessionManager.getSessionId(), Number(id), spec);
    if (current()) await showWorkflowText(ctx, 'Campaign created', `${created.state.authorization.id}\n0/${id} closed. Use open, then ordinary workflow_run approvals.`); return;
  }
  if (!id || action !== 'link' && runId || action === 'link' && !runId) throw new Error('Usage: /workflow campaign status|open|close|finish|stop ID, or link ID run-ID');
  const campaign = await Campaign.load(root, ctx.cwd, id);
  if (action === 'status') { await showWorkflowText(ctx, 'Assisted campaign status · read-only', boundary + '\n' + JSON.stringify(campaign.state, null, 2)); return; }
  if (!mutation) throw new Error('Unknown campaign command.');
  const blankChecks = campaign.state.authorization.spec.requiredChecks.map(id => ({ id, passed: false, result: 'Record the actual result; passed must explicitly be true.' }));
  const templates = {
    open: { topic: 'One substantive topic', purpose: 'Why this serves the intent', files: campaign.state.authorization.spec.allowedPaths.slice(0, 1), entryChecks: blankChecks },
    link: { candidateChecks: [blankChecks, blankChecks] },
    close: { prUrl: `https://github.com/${campaign.state.authorization.spec.forgeRepository}/pull/1`, head: '', merge: '', ciUrl: `https://github.com/${campaign.state.authorization.spec.forgeRepository}/actions/runs/1`, workflow: 'Acceptance workflow name', checkedOutCommit: '', ciSucceeded: false, acceptanceChecks: [blankChecks, blankChecks] },
    finish: { reason: 'No further substantive topic fits the authorized scope.' },
    stop: { reason: 'Explain failure, uncertainty or cancellation. Stops the ledger only; cancel active workflows separately.', outcome: 'cancelled' },
  };
  const edited = await form(`${action} · human attestation JSON`, templates[mutation]);
  if (edited === undefined) return;
  const event = await campaign.prepare(mutation, formJSON(edited), runId);
  if (!current()) throw new Error('Session/project changed; attestation not saved.');
  if (!await workflowDecision(ctx, { title: `Record campaign ${action}`, summary: [`Iteration ${campaign.state.closed + 1}/${campaign.state.authorization.maxIterations}`, 'Human attestation · not forge-verified'], detail: `${id}\n${eventSummary(event)}\n\n${boundary}`, yes: 'Yes · record', no: 'Do not record' })) return;
  if (!current()) throw new Error('Session/project changed; attestation not saved.');
  const saved = await campaign.append(event, ctx.sessionManager.getSessionId(), current);
  if (current()) await showWorkflowText(ctx, 'Campaign updated', `${id}: ${saved.state.status}; closed ${saved.state.closed}/${saved.state.authorization.maxIterations}. ${saved.state.current ? saved.state.current.proof ? 'Awaiting manual PR/merge/CI and close.' : 'Awaiting an ordinary approved workflow and link.' : 'No iteration launched.'}`);
}
