import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { safeText } from './dashboard.ts';
import { classifyPlan, nodeModel, parsePlan, REASONING_LEVELS, REASONING_LABELS as categoryLabel, type ModelProfile, type WorkflowInput, type WorkflowPlan } from './plan.ts';
import { profilePreference, saveProfilePreferences } from './profile-preferences.ts';
import { inspectRepository, validateWriteScope, type Repository } from './workspace.ts';
import { CheckRunner } from './checks.ts';
import { resolveLimits } from './budget.ts';
import { writeProposalDocument, verifyProposalDocument, type ProposalDocument } from './proposal-document.ts';
export type ApprovedPlan = { plan: WorkflowPlan; repository?: Repository; runner?: CheckRunner; document?: ProposalDocument };

export function checkModel(plan: WorkflowPlan, ctx: ExtensionContext, nodeId?: string): void {
  for (const node of plan.nodes.filter(item => nodeId === undefined || item.id === nodeId)) {
    const selected = nodeModel(plan, node);
    const model = ctx.modelRegistry.getAvailable().find(item => item.provider === selected.provider && item.id === selected.model);
    if (!model) throw new Error(`Approved model for ${node.id} is unavailable or unauthenticated. Submit a new proposal; no fallback will be chosen.`);
    const levels = getSupportedThinkingLevels(model);
    if (!levels.includes(selected.effort)) throw new Error(`Unsupported effort ${selected.effort} for ${node.id}. Available: ${levels.join(', ')}.`);
  }
}

export async function approvePlan(input: WorkflowInput, ctx: ExtensionContext, signal: AbortSignal, preferencesRoot: string): Promise<ApprovedPlan | undefined> {
  if (ctx.mode !== 'tui' || !ctx.hasUI) throw new Error('workflow_run requires interactive Pi TUI approval; headless execution is not enabled.');
  signal.throwIfAborted();
  if (!ctx.model) throw new Error('Select a model before proposing a workflow.');
  const plan = classifyPlan(parsePlan({ ...input, profiles: undefined, provider: ctx.model.provider, model: ctx.model.id, defaultEffort: input.defaultEffort ?? 'off', concurrency: input.concurrency ?? 2 }));
  let document = await writeProposalDocument(plan);
  signal.throwIfAborted();
  ctx.ui.notify(`DAG guardado en ${document.path}. Puedes revisarlo ahí; para cambiarlo, cancela y pide otra propuesta.`, 'info');
  const profiles: NonNullable<WorkflowPlan['profiles']> = {};
  for (const level of REASONING_LEVELS.filter(level => plan.nodes.some(node => node.reasoning!.level === level))) {
    const nodes = plan.nodes.filter(node => node.reasoning!.level === level);
    let preferred: ModelProfile | undefined;
    try { preferred = await profilePreference(preferencesRoot, ctx.cwd, level); }
    catch (error) { ctx.ui.notify(safeText(`Preferencia ${categoryLabel[level]} no válida: ${String(error)}. Selecciona explícitamente; no se ha aplicado.`), 'warning'); }
    const available = [...ctx.modelRegistry.getAvailable()];
    if (!available.length) throw new Error('No authenticated models available.');
    const matches = (m: typeof available[number]) => preferred && m.provider === preferred.provider && m.id === preferred.model;
    if (preferred && !available.some(matches)) ctx.ui.notify(safeText(`Modelo recordado para ${categoryLabel[level]} no disponible: ${preferred.provider}/${preferred.model}. Elige otro; no hay sustitución automática.`), 'warning');
    available.sort((a,b) => Number(!!matches(b)) - Number(!!matches(a)) || Number(b.provider === ctx.model!.provider && b.id === ctx.model!.id) - Number(a.provider === ctx.model!.provider && a.id === ctx.model!.id));
    const labels = available.map((model, i) => safeText(`${i + 1}. ${model.provider}/${model.id}${matches(model) ? ' · preferencia del proyecto' : ''} · esfuerzos: ${getSupportedThinkingLevels(model).join(', ')}`).replace(/\s+/g, ' '));
    const selected = await ctx.ui.select(safeText(`Modelo · ${categoryLabel[level]} · no arranca ningún nodo`), labels, { signal });
    signal.throwIfAborted(); if (selected === undefined) return undefined;
    const model = available[labels.indexOf(selected)]; if (!model) throw new Error('Invalid model selection.');
    const efforts = [...getSupportedThinkingLevels(model)];
    const remembered = preferred && model.provider === preferred.provider && model.id === preferred.model ? preferred : undefined;
    if (remembered && !efforts.includes(remembered.effort)) ctx.ui.notify(`Effort recordado ${remembered.effort} ya no compatible para ${categoryLabel[level]}; debes seleccionar uno compatible.`, 'warning');
    const requested = [...new Set(nodes.map(n => n.effort ?? plan.defaultEffort))];
    const suggestion = remembered && efforts.includes(remembered.effort) ? remembered.effort : requested.length === 1 && efforts.includes(requested[0]!) ? requested[0]! : efforts.includes(level) ? level : efforts[0];
    efforts.sort((a,b) => Number(b === suggestion) - Number(a === suggestion));
    const effort = await ctx.ui.select(`Effort · ${categoryLabel[level]} · ${model.provider}/${model.id} · propuesta ${suggestion} (necesidad y effort son independientes)`, efforts, { signal });
    signal.throwIfAborted(); if (effort === undefined) return undefined;
    if (!efforts.includes(effort as typeof efforts[number])) throw new Error('Unsupported effort selection.');
    profiles[level] = { provider: model.provider, model: model.id, effort: effort as typeof efforts[number] };
  }
  plan.profiles = profiles;
  for (const node of plan.nodes) delete node.effort;
  const budgetOptions = ['No — sin umbrales de tokens/coste (por defecto)', 'Sí — editar límites sugeridos'];
  const budgetChoice = await ctx.ui.select('¿Activar límites de presupuesto? Agentes, duración y resultados siempre están limitados.', budgetOptions, { signal });
  signal.throwIfAborted(); if (budgetChoice === undefined) return undefined;
  if (!budgetOptions.includes(budgetChoice)) throw new Error('Invalid budget selection.');
  if (budgetChoice === budgetOptions[1]) {
    const { spendingLimits: _previous, ...suggested } = resolveLimits(plan.limits);
    suggested.maxReportedCostUSD ??= 0.3;
    const edited = await ctx.ui.editor('Límites sugeridos editables · tokens/coste son umbrales observados, no factura máxima · Esc cancela', JSON.stringify(suggested, null, 2));
    signal.throwIfAborted(); if (edited === undefined) return undefined;
    if (edited.length > 8192) throw new Error('Budget configuration is too large.');
    const value = JSON.parse(edited);
    if (!value || typeof value !== 'object' || Array.isArray(value) || 'spendingLimits' in value) throw new Error('Edit numeric limits only; budget activation was selected separately.');
    plan.limits = { ...resolveLimits(value), spendingLimits: true };
  } else plan.limits = { ...resolveLimits(plan.limits), spendingLimits: false };
  const resolved = parsePlan(plan);
  checkModel(resolved, ctx);
  const writers = resolved.nodes.filter(node => node.mode === 'write');
  if (writers.length && !ctx.isProjectTrusted()) throw new Error('Writer requires a trusted project.');
  const repository = writers.length ? await inspectRepository(ctx.cwd, signal) : undefined;
  if (writers.length) await validateWriteScope(repository!, writers.flatMap(node => node.writePaths!), signal);
  signal.throwIfAborted();
  const runner = resolved.checks ? await CheckRunner.prepare(resolved.checks, signal) : undefined;
  let transferred = false;
  try {
    const assignments = resolved.nodes.map(node => `${node.id} · ${categoryLabel[node.reasoning!.level]} → ${JSON.stringify(nodeModel(resolved, node))} · ${node.reasoning!.reason}`);
    const details = [
      'ASIGNACIÓN POR CATEGORÍA (la clasificación no garantiza calidad/coste):', ...assignments,
      'Se recordarán modelo+effort por categoría en este proyecto solo al confirmar el plan. Son propuestas para el siguiente workflow, NO autorizaciones. Cancelar no cambia preferencias.',
      resolved.background ? `SEGUNDO PLANO. onExit=${resolved.background.onExit}; continue mantiene trabajo y consumo sin TUI. Reconectar no relanza ni aprueba. /workflow revise confirma cambios del DAG; /workflow review confirma publicación, con owner/nonce/hashes.` : 'Primer plano: cerrar la sesión cancela la ejecución.',
      resolved.automation ? `AUTO: ${resolved.automation.reason}. Ruta propuesta: ${resolved.nodes.length === 1 && !resolved.maxRevisions ? 'single' : 'workflow'}. Nunca autoriza modelos, esfuerzo, permisos o gastos por sí solo.` : 'Routing explícito/manual.',
      resolved.benchmark ? `BENCHMARK ${resolved.benchmark.caseId}: ${resolved.benchmark.objective}. Solo este run, sin otra variante automática ni calidad inventada.` : 'Sin etiqueta de benchmark.',
      'AGENTES: read, read_chunk, grep, find, ls; sin shell ni escritura directa. Descubrimiento de extensiones desactivado; solo helper read_chunk propio para paginación UTF-8. Las lecturas pueden enviarse al proveedor seleccionado y no están confinadas al proyecto.',
      writers.length ? `${writers.length === 1 ? 'ESCRITOR ÚNICO' : `ESCRITORES EXCLUSIVOS (${writers.length})`}: ${JSON.stringify(writers.map(({id,writePaths})=>({id,writePaths})))}. Worktree por tarea desde ${repository!.root} @ ${repository!.base}. Integración aislada secuencial, checks individuales y combinados, revisor de todos. Segunda aprobación para guardar parche de integración MANUAL; NO modifica tu rama. Git comparte objetos/metadatos y puede retener objetos hasta GC.` : 'Sin escritor: solo exploración.',
      runner ? `PRUEBAS APROBADAS: ${JSON.stringify(runner.checks)}. Solo Docker local, imagen por ID, sin pull/red/credenciales, nonroot/rootfs y snapshot read-only, capacidades y recursos limitados. Sin fallback al host.` : 'Sin comandos de prueba: un cambio NO se etiquetará verificado.',
      'Revisión independiente y referencias exactas SHA-256 con entrega completa requerida, incluidos logs. Entradas grandes se leen por páginas verificadas; una lectura incompleta bloquea el nodo. Esto acredita entrega, no comprensión. Tests/revisión ausentes o fallidos nunca equivalen a éxito funcional. Aceptar un parche no lo verifica.',
      'Artefactos privados: plan/asignaciones, texto final, eventos acotados sin razonamiento/argumentos, diff/checks; recuperables sin replay ni purga automática. No incluyas secretos.',
      resolved.maxRevisions ? `PLAN DINÁMICO: hasta ${resolved.maxRevisions} propuestas/ciclos (incluidos fallidos/rechazados). Aprobación humana adicional, sin relanzar writers/reviewers/planners intentados, sin ampliar perfiles/scope/budget; una categoría nueva sin perfil requiere otra propuesta autorizada.` : 'Plan estático: no se admiten etapas nuevas.',
      ...REASONING_LEVELS.filter(level=>profiles[level]).map(level=>{ const p=profiles[level]!; const model=ctx.modelRegistry.find(p.provider,p.model);return `${categoryLabel[level]} ${p.provider}/${p.model} · ${p.effort}. Tarifa catálogo USD/M tokens: entrada ${model?.cost?.input ?? '—'}, salida ${model?.cost?.output ?? '—'}; no estimación del run ni factura.`; }),
      resolved.limits!.spendingLimits === false ? 'PRESUPUESTO OPCIONAL DESACTIVADO: no se aplican los umbrales de tokens/coste indicados como sugerencias. Puede seguir habiendo gasto hasta los límites técnicos; consumo reportado siempre visible.' : 'PRESUPUESTO ACTIVADO: tokens/coste son umbrales observados, telemetría tardía o ausente puede superarlos; no son topes de facturación.',
      'Agentes/duración/resultados: límites host siempre activos. No ampliar/reintentar automáticamente.',
      'Cambiar /model o preferencias posteriormente no cambia este plan. Si falta un modelo/effort, se bloquea sin fallback. Cancelar aquí no lanza nodos.',

    ].join('\n');
    document = await writeProposalDocument(resolved, details, document);
    signal.throwIfAborted();
    await verifyProposalDocument(document);
    const accepted = await ctx.ui.confirm('¿Ejecutar este plan y esta configuración exactos?', `Puedes revisar el DAG, perfiles, alcance, checks y límites en:\n${document.path}\n\nConfirmar autoriza ejecutar ese plan y guardar preferencias, no integrar cambios en tu rama. Cancelar no lanza agentes.`, { signal, timeout: 120_000 });
    signal.throwIfAborted(); if (!accepted) return undefined;
    await verifyProposalDocument(document);
    checkModel(resolved, ctx);
    await saveProfilePreferences(preferencesRoot, ctx.cwd, profiles, signal);
    signal.throwIfAborted(); transferred = true;
    return { plan: resolved, repository, runner, document };
  } finally { if (!transferred) await runner?.dispose(); }
}
