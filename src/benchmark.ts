import * as fs from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { Type, type Static } from 'typebox';
import { Compile } from 'typebox/compile';
import { digest } from './evidence.ts';
import { loadHistory } from './history.ts';
import { privateBytes, privateDirectory, syncDirectory } from './storage.ts';
import { parsePlan, type WorkflowInput, type WorkflowPlan } from './plan.ts';
import { risk, strategy } from './automation.ts';

const runPattern = /^run-\d{13}-[a-f0-9-]{36}$/;
const json = async (path: string) => JSON.parse((await privateBytes(path, 1024 * 1024)).toString('utf8'));
export const AssessmentSchema = Type.Object({
  quality: Type.Union([Type.Integer({ minimum: 1, maximum: 5 }), Type.Null()]),
  humanCorrections: Type.Union([Type.Integer({ minimum: 0, maximum: 10000 }), Type.Null()]),
  recovery: Type.Unsafe<'not-tested' | 'passed' | 'failed'>({ type: 'string', enum: ['not-tested', 'passed', 'failed'] }),
  unauthorizedEffects: Type.Unsafe<'not-inspected' | 'none-observed' | 'observed'>({ type: 'string', enum: ['not-inspected', 'none-observed', 'observed'] }),
  notes: Type.String({ maxLength: 2000 }),
}, { additionalProperties: false });
export type Assessment = Static<typeof AssessmentSchema>;
const assessmentValidator = Compile(AssessmentSchema);
export const emptyAssessment: Assessment = { quality: null, humanCorrections: null, recovery: 'not-tested', unauthorizedEffects: 'not-inspected', notes: '' };
export function parseAssessment(value: unknown): Assessment {
  if (!assessmentValidator.Check(value) || !value.notes.isWellFormed() || /[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u.test(value.notes)) throw new Error('Invalid human assessment; unknown is null/not-tested/not-inspected, not zero.');
  return structuredClone(value) as Assessment;
}
export async function savedRun(root: string, cwd: string, id: string) {
  if (!runPattern.test(id)) throw new Error('Invalid run ID.');
  const loaded = await loadHistory(root, cwd, id);
  if (loaded.warnings.length || loaded.runs.length !== 1) throw new Error(`Saved run is not valid: ${loaded.warnings.join('; ')}`);
  return readValidatedRun(root, cwd, id, loaded.runs[0]!);
}
async function readValidatedRun(root: string, cwd: string, id: string, records: Awaited<ReturnType<typeof loadHistory>>['runs'][number]) {
  const directory = join(root, digest(await fs.realpath(cwd)), id);
  const identityBytes = await privateBytes(join(directory, 'identity.json'), 1024 * 1024);
  const manifestBytes = await privateBytes(join(directory, 'manifest.json'), 1024 * 1024);
  const seal = await json(join(directory, 'commit.json'));
  if (seal.identitySha256 !== digest(identityBytes) || seal.manifestSha256 !== digest(manifestBytes)) throw new Error('Run changed after validation.');
  const identity = JSON.parse(identityBytes.toString()); const manifest = JSON.parse(manifestBytes.toString());
  const plan = parsePlan(identity.configuration.plan);
  return { id, directory, identity, manifest, plan, manifestSha256: digest(manifestBytes), records };
}
type SavedRun = Awaited<ReturnType<typeof savedRun>>;
const assessmentPath = async (root: string, cwd: string, id: string) => join(root, 'assessments', digest(await fs.realpath(cwd)), `${id}.json`);
export async function assessRun(root: string, cwd: string, id: string, value: unknown, session: string): Promise<void> {
  const assessment = parseAssessment(value); const run = await savedRun(root, cwd, id);
  if (!run.plan.benchmark) throw new Error('Only explicitly tagged benchmark runs can be assessed.');
  const path = await assessmentPath(root, cwd, id); await privateDirectory(dirname(path));
  const file = await fs.open(path, 'wx', 0o600);
  try { await file.writeFile(JSON.stringify({ version: 1, runId: id, manifestSha256: run.manifestSha256, session, at: Date.now(), assessment })); await file.sync(); }
  catch (error) { await fs.rm(path, { force: true }); throw error; }
  finally { await file.close(); }
  await syncDirectory(dirname(path));
}
async function assessmentFor(root: string, cwd: string, run: SavedRun): Promise<Assessment | null> {
  try {
    const value = await json(await assessmentPath(root, cwd, run.id));
    if (value.version !== 1 || value.runId !== run.id || value.manifestSha256 !== run.manifestSha256 || typeof value.session !== 'string' || !Number.isFinite(value.at)) throw new Error('Assessment is not bound to the saved result.');
    return parseAssessment(value.assessment);
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
function comparisonKey(run: SavedRun): string | undefined {
  if (!run.identity.initial.hash || !run.records.every(record => record.recovery?.includes('Freshness: current.'))) return undefined;
  const { plan } = run;
  return digest(JSON.stringify({ objective: plan.benchmark!.objective, snapshot: run.identity.initial.hash, runtime: run.identity.runtime, assignments: [...new Set(run.records.map(record => JSON.stringify({ category: record.reasoning?.level ?? 'legacy', role: record.mode ?? 'read', provider: record.provider, model: record.model, effort: record.effort })))].sort(), limits: plan.limits, paths: plan.nodes.flatMap(n => n.writePaths ?? []).sort(), checks: run.identity.configuration.pinnedChecks ?? [], background: plan.background ?? null }));
}
export async function benchmarkReport(root: string, cwd: string, caseId: string) {
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(caseId)) throw new Error('Invalid benchmark case ID.');
  const loaded = await loadHistory(root, cwd); const rows = [];
  for (const records of loaded.runs) {
    const id = records[0]!.runId!;
    // Incomplete runs stay in history, but are never silently counted as completed benchmarks.
    if (!records[0]!.evidencePath?.endsWith('/manifest.json')) continue;
    const run = await readValidatedRun(root, cwd, id, records); if (run.plan.benchmark?.caseId !== caseId) continue;
    const report = run.manifest.report; const budget = run.records[0]?.budget;
    const elapsed = (end: unknown) => typeof end === 'number' && Number.isFinite(end) && Number.isFinite(report.executionStartedAt) && end >= report.executionStartedAt ? end - report.executionStartedAt : null;
    rows.push({ runId: id, at: run.identity.createdAt, strategy: strategy(run.plan), risk: risk(run.plan), assignments: run.records.map(record => ({ node: record.nodeId, attempt: record.attemptId, validity: record.validity, category: record.reasoning?.level ?? 'legacy', provider: record.provider, model: record.model, effort: record.effort, effectiveEffort: record.effectiveEffort })), state: report.state, verification: report.verification?.status, executionMs: elapsed(report.executionFinishedAt), wallMs: elapsed(report.finishedAt), tokens: budget?.observedTokens ?? null, reportedCostUSD: budget?.reportedCost ?? null, usageComplete: budget?.usageComplete ?? false, assessment: await assessmentFor(root, cwd, run), comparisonKey: comparisonKey(run) ?? null, manifestSha256: run.manifestSha256 });
  }
  rows.sort((a,b) => a.at - b.at);
  const single = rows.findLast(row => row.strategy === 'single'), workflow = rows.findLast(row => row.strategy === 'workflow');
  const comparable = !!single?.comparisonKey && single.comparisonKey === workflow?.comparisonKey;
  return { caseId, measurementScope: 'Delegated-run usage only: excludes parent-model/planning usage and initial approval time. Wall time includes final publication/cleanup, not manifest seal I/O. Snapshot matching covers supported Git inputs, not ignored/external files, mutable providers or exact prompt bytes. No billing or general safety guarantee.', rows, pair: { single: single?.runId ?? null, workflow: workflow?.runId ?? null, comparable }, interpretation: !comparable ? 'No comparable pair: need same objective, current supported snapshot/runtime, model/effort, budget, checks and paths.' : 'Matched declared inputs only; inspect human quality/corrections/recovery/effects and incomplete usage. No automatic winner or provider routing.', warnings: loaded.warnings };
}

/** Reuse data, not effects or approval: the caller must propose this input through the ordinary TUI again. */
export async function reusablePlan(root: string, cwd: string, id: string): Promise<WorkflowInput> {
  const run = await savedRun(root, cwd, id);
  if (run.manifest.report.state !== 'completed' || run.manifest.report.verification?.status !== 'passed' || !run.records.filter(record => record.validity !== 'invalidated').every(record => record.verification?.status === 'passed' && record.status === 'completed')) throw new Error('Reuse requires a current confirmed passed run, not stale/unknown/incomplete/declined evidence.');
  let plan = run.plan;
  const version = run.manifest.report.planVersion;
  if (version) plan = parsePlan((await json(join(run.directory, `plan-v${version}.json`))).plan);
  const { provider: _provider, model: _model, benchmark: _benchmark, automation: _automation, profiles: _profiles, ...input } = plan;
  if (input.checks) input.checks = input.checks.map(spec => {
    const pinned = run.identity.configuration.pinnedChecks?.find((check: any) => check.id === spec.id);
    if (!pinned?.imageId) throw new Error('Verified procedure is missing pinned checks.');
    return { ...spec, image: pinned.imageId };
  });
  return structuredClone(input);
}
