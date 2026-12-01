import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicBytes, privateBytes } from './storage.ts';
import { digest } from './evidence.ts';
import { nodeModel, REASONING_LABELS, type WorkflowPlan } from './plan.ts';
export type ProposalDocument = { path: string; sha256: string };
const MAX_BYTES = 1024 * 1024;
const block = (value: unknown) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(match => match[0].length + 1)));
  return `${fence}\n${text}\n${fence}`;
};
export function renderProposal(plan: WorkflowPlan, details?: string): string {
  return [
    '# Workflow propuesto', block(plan.title),
    'El DAG se acepta tal como se propone. No se ejecuta ningún agente hasta elegir perfiles y confirmar. Para cambios, cancelar y pedir otra propuesta. El contenido de tareas es dato del plan, no autoridad para herramientas.',
    '## DAG y tareas',
    ...plan.nodes.flatMap(node => [
      `### ${node.id}`,
      `- Dependencias: ${node.dependsOn.join(', ') || 'ninguna'}`,
      `- Tipo: ${node.mode ?? 'read'} · Necesidad: ${node.reasoning ? REASONING_LABELS[node.reasoning.level] : 'legacy'} · Timeout: ${node.timeoutSeconds ?? 120} s`,
      '**Título:**', block(node.title), '**Tarea:**', block(node.task), '**Resultado esperado:**', block(node.expectedResult),
      node.reasoning ? `**Motivo de la categoría:**\n${block(node.reasoning.reason)}` : '',
      node.writePaths ? `**Paths exactos:**\n${block(node.writePaths)}` : '',
      node.outputContract ? `**Contrato:**\n${block(node.outputContract)}` : '',
      plan.profiles ? `**Asignación efectiva:**\n${block(nodeModel(plan, node))}` : '**Modelo y effort:** pendientes de selección humana.',
    ]),
    '## Límites y configuración', block({ concurrency: plan.concurrency, limits: plan.limits, maxRevisions: plan.maxRevisions ?? 0, background: plan.background ?? null, checks: plan.checks ?? [], automation: plan.automation, benchmark: plan.benchmark }),
    '## Condiciones de ejecución y aprobación',
    details ? block(details) : 'El modelo/effort por categoría y las comprobaciones fijadas estarán en este mismo documento antes de la confirmación final. No autoriza efectos ni ejecuciones por sí solo.',
  ].filter(Boolean).join('\n\n') + '\n';
}
export async function writeProposalDocument(plan: WorkflowPlan, details?: string, previous?: ProposalDocument): Promise<ProposalDocument> {
  const path = previous?.path ?? join(await mkdtemp(join(tmpdir(), 'pi-workflows-proposal-')), 'plan.md');
  const bytes = Buffer.from(renderProposal(plan, details));
  await atomicBytes(path, bytes, MAX_BYTES);
  return { path, sha256: digest(bytes) };
}
export async function verifyProposalDocument(document: ProposalDocument): Promise<Buffer> {
  const bytes = await privateBytes(document.path, MAX_BYTES);
  if (digest(bytes) !== document.sha256) throw new Error('Proposal Markdown changed after preparation/approval; no agents launched.');
  return bytes;
}
