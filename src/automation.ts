import { Type, type Static } from 'typebox';
import { Compile } from 'typebox/compile';
import { LimitsSchema } from './budget.ts';
import { EFFORTS, WorkflowInputSchema, parsePlan, type WorkflowInput, type WorkflowPlan } from './plan.ts';

export const AutoInputSchema = Type.Object({
  task: Type.String({ minLength: 1, maxLength: 2000 }),
  areas: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 400 }), { minItems: 1, maxItems: 4, uniqueItems: true })),
  plan: Type.Optional(WorkflowInputSchema),
  defaultEffort: Type.Optional(Type.Unsafe<typeof EFFORTS[number]>({ type: 'string', enum: [...EFFORTS] })),
  limits: Type.Optional(LimitsSchema),
  benchmarkCase: Type.Optional(Type.String({ pattern: '^[a-z][a-z0-9-]{0,47}$' })),
  baseline: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export type AutoInput = Static<typeof AutoInputSchema>;
const validator = Compile(AutoInputSchema);
export const strategy = (plan: WorkflowPlan) => plan.nodes.length === 1 && !plan.maxRevisions ? 'single' : 'workflow';
export const risk = (plan: WorkflowPlan) => plan.nodes.some(n => n.mode === 'write') ? 'scoped-write' : 'read-only';
export type Routing = { source: 'auto'; proposed: 'single' | 'workflow'; reason: string; selected?: 'single' | 'workflow'; risk?: string };

/** Shape-based routing, not a claim to understand arbitrary task complexity or grant permissions. */
export function routeAuto(value: unknown): { input: WorkflowInput; routing: Routing } {
  if (!validator.Check(value)) throw new Error('Invalid automatic task/areas/plan.');
  const params = structuredClone(value) as AutoInput;
  if (params.baseline && !params.benchmarkCase) throw new Error('Baseline requires an explicit benchmark case.');
  if (params.plan && (params.areas || params.limits || params.defaultEffort || params.baseline)) throw new Error('An explicit plan cannot silently override areas/limits/effort/baseline. Edit the plan instead.');
  const areas = params.areas ?? [];
  if ([params.task, ...areas].some(text => !text.trim() || !text.isWellFormed() || /[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u.test(text))) throw new Error('Invalid task/area text.');
  const goal = [params.task, ...areas.map((area, i) => `Area ${i + 1}: ${area}`)].join('\n');
  let input: WorkflowInput;
  if (params.plan) input = params.plan;
  else {
    const split = !params.baseline && areas.length > 1;
    input = {
      title: split ? 'Auto: exploración por áreas y síntesis' : 'Auto: agente único',
      concurrency: split ? Math.min(4, areas.length) : 1, defaultEffort: params.defaultEffort ?? 'off',
      limits: params.limits ?? { maxAgents: split ? areas.length + 1 : 1 },
      nodes: split ? [
        ...areas.map((area, i) => ({ id: `area-${i + 1}`, title: `Área ${i + 1}`, task: `${params.task}\n\nExplore only this area: ${area}`, expectedResult: 'Concise findings with file evidence; no changes.', dependsOn: [], mode: 'read' as const })),
        { id: 'summary', title: 'Síntesis', task: `Synthesize the findings for this objective:\n${goal}`, expectedResult: 'One evidence-based answer; distinguish unknowns and contradictions.', dependsOn: areas.map((_, i) => `area-${i + 1}`), mode: 'read' },
      ] : [{ id: 'single', title: 'Agente único', task: goal, expectedResult: 'One evidence-based answer; read-only, no changes.', dependsOn: [], mode: 'read' }],
    };
  }
  if (params.benchmarkCase) input.benchmark = { caseId: params.benchmarkCase, objective: goal };
  const parsed = parsePlan({ ...input, provider: 'pending', model: 'pending', defaultEffort: input.defaultEffort ?? 'off', concurrency: input.concurrency ?? 2 });
  input.automation = { proposed: strategy(parsed), reason: params.plan ? 'Explicit scoped plan supplied; all ordinary approvals still required.' : params.baseline ? 'Explicit single-agent benchmark baseline; same objective and areas.' : areas.length > 1 ? `${areas.length} explicit areas: independent readers plus synthesis.` : 'At most one explicit area: one read-only agent; no planner overhead.' };
  return { input, routing: { source: 'auto', ...input.automation } };
}
