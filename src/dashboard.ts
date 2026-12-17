import type { Theme } from '@earendil-works/pi-coding-agent';
import { ScrollView, SelectList, Text, replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth, type KeybindingsManager, type TUI } from '@earendil-works/pi-tui';
import type { AgentOutcome } from './agent.ts';
import { REASONING_LABELS, type Effort, type WorkflowNode } from './plan.ts';
import type { BudgetSnapshot } from './budget.ts';
import type { Verification } from './contracts.ts';
import { totalUsage, type UsageSnapshot } from './usage.ts';

export type RunStatus = AgentOutcome | 'interrupted' | 'uncertain' | 'stale' | 'unverified' | 'validating' | 'awaiting_review' | 'budget_exceeded' | 'pending' | 'blocked' | 'starting' | 'running' | 'cleaning' | 'cancelling';
export type RunRecord = {
  id: string;
  workflowId?: string;
  runId?: string;
  supervisorId?: string;
  attemptId?: string;
  planVersion?: number;
  validity?: 'invalidated';
  recovery?: string;
  nodeId?: string;
  title?: string;
  dependsOn?: string[];
  reasoning?: WorkflowNode['reasoning'];
  effort?: Effort;
  effectiveEffort?: Effort;
  status: RunStatus;
  outcome?: AgentOutcome;
  provider: string;
  model: string;
  startedAt: number;
  finishedAt?: number;
  activity: string;
  usage?: UsageSnapshot;
  result?: string;
  error?: string;
  fullOutputPath?: string;
  budget?: BudgetSnapshot;
  mode?: 'read' | 'write' | 'review' | 'plan';
  evidencePath?: string;
  resultRef?: string;
  inputsRef?: string;
  inputComplete?: boolean;
  contractValidated?: boolean;
  verification?: Verification;
  writePaths?: string[];
  workspace?: string;
  integrationWorkspace?: string;
  patchPath?: string;
};
const status: Record<RunStatus, string> = {
  interrupted: 'interrumpido', uncertain: 'incierto', stale: 'obsoleto', unverified: 'no verificado', validating: 'validando', awaiting_review: 'revisión', budget_exceeded: 'límite', pending: 'pendiente', blocked: 'bloqueado', starting: 'arrancando', running: 'ejecutando', cleaning: 'cerrando', cancelling: 'cancelando',
  completed: 'completado', failed: 'fallido', cancelled: 'cancelado', timed_out: 'timeout',
};

const stateLabel = (run: RunRecord) => run.validity === 'invalidated' ? 'invalidado' : status[run.status];
export function safeText(text: string): string {
  return stripTerminalSequences(text).split('\n').map(replaceControlCharacters).join('\n')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '');
}
const lineText = (text: string) => replaceControlCharacters(safeText(text));
export const elapsed = (run: RunRecord, now = Date.now()) => `${Math.max(0, Math.floor(((run.finishedAt ?? now) - run.startedAt) / 1_000))}s`;
export function usageText(usage?: UsageSnapshot): string {
  if (!usage) return 'tokens — | USD — (no disponible)';
  const t = usage.tokens;
  return `↑${t.input} ↓${t.output} R${t.cacheRead} W${t.cacheWrite} Σ${t.total} | USD ${usage.cost === undefined ? '—' : usage.cost.toLocaleString('en-US', { maximumSignificantDigits: 5 })} (${usage.final ? 'final Pi' : 'parcial'})`;
}
export const nodeLabel = (run: RunRecord) => run.nodeId ? run.id : `${run.id}/n1`;
export function runLine(run: RunRecord): string {
  return lineText(`${nodeLabel(run)} ${stateLabel(run)} | ${elapsed(run)} | ${usageText(run.usage)}`);
}
export function totalsText(runs: readonly RunRecord[]): string {
  const workflows = new Set(runs.map(run => run.workflowId ?? run.id)).size;
  return `${workflows} workflows · ${runs.length} nodos retenidos | ${usageText(totalUsage(runs.map(run => run.usage)))} — no sumar al total de Pi`;
}

/** UI only: reads executor state; never schedules or prompts a model. */
export function createDashboard(
  getRuns: () => readonly RunRecord[], cancel: (id: string) => void,
  tui: TUI, theme: Theme, kb: KeybindingsManager, done: () => void,
  getNotices: () => readonly string[] = () => [],
) {
  let selectedId: string | undefined;
  let list: SelectList | undefined;
  let items: RunRecord[] = [];
  let pageSize = 1;
  let detail = false;
  let noticesOpen = false;
  let confirmCancel = false;
  let disposed = false;
  const text = new Text('', 0, 0);
  const scroll = new ScrollView(text, { scrollbar: 'hidden', overscroll: 'contain' });
  const tick = setInterval(() => { if (!disposed) tui.requestRender(); }, 500);
  tick.unref();
  const selected = () => getRuns().find(run => run.id === selectedId);
  const close = () => { component.dispose(); done(); };
  const component = {
    capturesViewportInput: true,
    render(width: number): string[] {
      const runs = getRuns();
      const height = Math.max(3, Math.floor(tui.terminal.rows * 0.9));
      const fit = (line: string) => truncateToWidth(line, Math.max(1, width), '…', true);
      const surface = (lines: string[]) => lines.map(line => theme.bg('customMessageBg', fit(line)));
      const key = (action: Parameters<KeybindingsManager['getKeys']>[0]) => kb.getKeys(action).join('/') || 'sin tecla';
      if (noticesOpen) {
        text.setText(getNotices().join('\n\n') || 'No hay avisos en esta sesión.');
        const lines = scroll.render(Math.max(1, width));
        scroll.updateLayout(lines.length, Math.max(0, height - 2), () => tui.requestRender());
        return surface(['Avisos de workflows', ...lines.slice(scroll.scrollTop, scroll.scrollTop + scroll.viewportHeight), `${key('tui.select.cancel')} volver`].slice(0, height));
      }
      if (height < 9 || width < 16) return surface(['Workflows', 'Amplía la terminal para ver el dashboard.', `${key('tui.select.cancel')} cierra sin cancelar`].slice(0, Math.max(1, tui.terminal.rows)));
      const bodyWidth = width - 4;
      const compact = height < 16;
      const row = (content: string) => theme.fg('border', '│') + ' ' + truncateToWidth(content, bodyWidth, '…', true) + ' ' + theme.fg('border', '│');
      const separator = theme.fg('border', '├' + '─'.repeat(width - 2) + '┤');
      const title = '─ Workflows ';
      const top = theme.fg('border', '╭') + theme.fg('accent', title) + theme.fg('border', '─'.repeat(Math.max(0, width - 2 - visibleWidth(title))) + '╮');
      const bottom = theme.fg('border', '╰' + '─'.repeat(width - 2) + '╯');
      const pending = runs.filter(item => item.status === 'pending').length;
      const active = runs.filter(item => item.finishedAt === undefined && item.status !== 'pending').length;
      const complete = runs.filter(item => item.status === 'completed').length;
      const header = [top, row(theme.fg('accent', `${active} activos · ${pending} pendientes · ${complete} completados · ${runs.length - active - pending - complete} otros finalizados`))];
      if (!compact) header.push(row(theme.fg('dim', totalsText(runs))));
      header.push(separator);
      if (!selectedId || !runs.some(item => item.id === selectedId)) selectedId = runs.at(-1)?.id;
      const run = selected();
      if (!compact && run?.budget) {
        const b = run.budget;
        const tokens = b.observedTokens === 0 && !b.usageComplete ? '—' : `${b.observedTokens}${b.usageComplete ? '' : '*'}`;
        header.splice(header.length - 1, 0, row(theme.fg(b.reason ? 'error' : 'dim', lineText(b.reason ?? `Presupuesto: agentes ${b.launched}/${b.limits.maxAgents} · tiempo ${b.limits.maxDurationSeconds}s · tokens ${tokens}/${b.limits.spendingLimits === false ? 'sin umbral (coste también)' : b.limits.maxTokens} · bytes ${b.retainedBytes}/${b.limits.maxResultBytesTotal}`))));
      }
      if (!compact && run?.verification) header.splice(header.length - 1, 0, row(theme.fg(run.verification.status === 'passed' ? 'success' : run.verification.status === 'failed' ? 'error' : 'warning', `Verificación: ${run.verification.status} — ejecución completada no significa cambio verificado`)));
      const footer = [separator];
      if (!compact) {
        footer.push(row(lineText(run ? `Modelo: ${run.provider}/${run.model} · Esfuerzo: ${run.effort ?? 'off'} (efectivo: ${run.effectiveEffort ?? '—'})` : 'Sin nodo seleccionado')));
        footer.push(row(lineText(`Actividad: ${run?.activity ?? '—'}`)), separator);
      }
      footer.push(row(theme.fg(confirmCancel ? 'warning' : 'dim', confirmCancel
        ? `¿Cancelar ${selectedId} (workflow completo)? ${key('tui.select.confirm')} confirma; ${key('tui.select.cancel')} vuelve`
        : `${key('tui.select.up')}/${key('tui.select.down')} ${detail ? 'scroll' : 'seleccionar'} · ${key('tui.select.confirm')} ${detail ? 'volver' : 'detalle'} · c cancelar workflow`)));
      footer.push(row(theme.fg('dim', `${key('tui.select.cancel')} ${detail ? 'volver a nodos' : 'cerrar — el trabajo continúa'} · a avisos (${getNotices().length}) · * consumo parcial`)), bottom);
      const tableWidth = Math.max(1, bodyWidth - 4);
      const columns = tableWidth >= 60 ? [10, 12, 8, 12, 14] : tableWidth >= 40 ? [8, 12, 7, 10] : tableWidth >= 30 ? [8, 12, 7] : [8, 12];
      const cells = (values: string[], coloredStatus?: RunStatus) => columns.map((size, index) => {
        const value = truncateToWidth(values[index] ?? '', size, '…', true);
        if (index !== 1 || !coloredStatus) return value;
        const color = coloredStatus === 'completed' ? 'success' : coloredStatus === 'failed' || coloredStatus === 'timed_out' || coloredStatus === 'budget_exceeded' ? 'error' : 'warning';
        return theme.fg(color, value);
      }).join(' ');
      header.push(row(theme.fg('accent', detail ? `DETALLE · ${run ? nodeLabel(run) : '—'}` : '  ' + cells(['NODO', 'ESTADO', 'TIEMPO', 'TOKENS', 'COSTE USD']))));
      const bodyHeight = Math.max(1, height - header.length - footer.length);
      let body: string[];
      if (detail && run) {
        text.setText(safeText([
          `${nodeLabel(run)} · ${run.title ?? 'Exploración'} · intento ${run.attemptId ?? '1'} · ${stateLabel(run)} · ${elapsed(run)}`,
          `${run.provider}/${run.model} · esfuerzo solicitado/efectivo: ${run.effort ?? 'off'}/${run.effectiveEffort ?? '—'}`,
          usageText(run.usage), `Actividad: ${run.activity}`,
          ...(run.dependsOn ? [`Dependencias: ${run.dependsOn.join(', ') || 'ninguna'}`] : []),
          ...(run.error ? [`Error/motivo: ${run.error}`] : []),
          ...(run.fullOutputPath ? [`Resultado completo: ${run.fullOutputPath}`] : []),
          ...(run.evidencePath ? [`Evidencia: ${run.evidencePath}`] : []),
          ...(run.runId ? [`Run persistente: ${run.runId}`] : []),
          ...(run.planVersion ? [`Plan v${run.planVersion} · intento ${run.attemptId ?? run.nodeId} · ${run.validity ?? 'vigente'}; ejecución histórica conservada`] : []),
          ...(run.supervisorId ? [`Supervisor: ${run.supervisorId} · /workflow inspect|reconnect|cancel ${run.supervisorId}`] : []),
          ...(run.recovery ? [`Recuperación: ${run.recovery}`] : []),
          '', run.result ?? 'Sin resultado final disponible.', '',
          ...(run.resultRef ? [`Resultado SHA-256: ${run.resultRef}`] : []),
          ...(run.inputsRef ? [`Entrega de entradas: ${run.inputComplete ? 'completa' : 'incompleta'} · ${run.inputsRef}`] : []),
          ...(run.verification ? [`Verificación: ${JSON.stringify(run.verification)}`] : []),
          ...(run.patchPath ? [`Parche para integración manual (rama intacta): ${run.patchPath}`] : []),
          ...(run.budget ? [`Presupuesto: ${JSON.stringify(run.budget)}`] : []),
          ...(run.reasoning ? [`Necesidad de razonamiento: ${REASONING_LABELS[run.reasoning.level]} · ${run.reasoning.reason}`] : []),
          ...(run.mode === 'write' ? [`Escritor: ${JSON.stringify(run.writePaths)} · workspace: ${run.workspace ?? 'pendiente'}${run.integrationWorkspace ? ` · integración aislada: ${run.integrationWorkspace}` : ''}`] : []),
        ].join('\n')));
        const lines = scroll.render(bodyWidth);
        scroll.updateLayout(lines.length, bodyHeight, () => tui.requestRender());
        body = lines.slice(scroll.scrollTop, scroll.scrollTop + scroll.viewportHeight);
      } else {
        items = [...runs].reverse();
        pageSize = Math.max(1, bodyHeight - 1);
        list = new SelectList(items.map(item => {
          const partial = item.usage && !item.usage.final ? '*' : '';
          const tokens = item.usage ? `${item.usage.tokens.total}${partial}` : '—';
          const cost = item.usage?.cost === undefined ? '—' : item.usage.cost.toLocaleString('en-US', { maximumSignificantDigits: 5 }) + partial;
          return { value: item.id, label: cells([nodeLabel(item), stateLabel(item), elapsed(item), tokens, cost], item.validity === 'invalidated' ? 'stale' : item.status) };
        }), pageSize, {
          selectedPrefix: value => theme.fg('accent', value), selectedText: value => theme.bg('selectedBg', value),
          description: value => value, scrollInfo: value => theme.fg('dim', value), noMatch: value => theme.fg('dim', value),
        });
        list.setSelectedIndex(Math.max(0, items.findIndex(item => item.id === selectedId)));
        body = items.length ? list.render(bodyWidth) : ['Sin delegaciones desde la última carga/cambio de rama.'];
      }
      const viewport = body.slice(0, bodyHeight);
      while (viewport.length < bodyHeight) viewport.push('');
      return surface([...header, ...viewport.map(row), ...footer]);
    },
    handleInput(data: string): void {
      if (disposed) return;
      if (noticesOpen) {
        if (kb.matches(data, 'tui.select.cancel') || data === 'a') { noticesOpen = false; scroll.scrollToStart(); }
        else if (kb.matches(data, 'tui.select.up')) scroll.scrollBy(-1);
        else if (kb.matches(data, 'tui.select.down')) scroll.scrollBy(1);
        else if (kb.matches(data, 'tui.select.pageUp')) scroll.scrollBy(-scroll.viewportHeight);
        else if (kb.matches(data, 'tui.select.pageDown')) scroll.scrollBy(scroll.viewportHeight);
      } else if (confirmCancel) {
        if (kb.matches(data, 'tui.select.confirm')) { if (selectedId) cancel(selectedId); confirmCancel = false; }
        else if (kb.matches(data, 'tui.select.cancel')) confirmCancel = false;
      } else if (kb.matches(data, 'tui.select.cancel')) {
        if (detail) detail = false; else { close(); return; }
      } else if (data === 'a' && !detail) {
        noticesOpen = true; scroll.scrollToStart();
      } else if (data === 'c') {
        const run = selected();
        if (run && run.finishedAt === undefined) confirmCancel = true;
      } else if (kb.matches(data, 'tui.select.confirm')) {
        detail = !detail;
        scroll.scrollToStart();
      } else {
        const up = kb.matches(data, 'tui.select.up');
        const down = kb.matches(data, 'tui.select.down');
        const pageUp = kb.matches(data, 'tui.select.pageUp');
        const pageDown = kb.matches(data, 'tui.select.pageDown');
        if (detail) scroll.scrollBy(up ? -1 : down ? 1 : pageUp ? -scroll.viewportHeight : pageDown ? scroll.viewportHeight : 0);
        else if (list && items.length && (up || down || pageUp || pageDown)) {
          const index = items.findIndex(item => item.id === selectedId);
          list.setSelectedIndex(Math.max(0, Math.min(items.length - 1, index + (up ? -1 : down ? 1 : pageUp ? -pageSize : pageSize))));
          selectedId = list.getSelectedItem()?.value;
        }
      }
      tui.requestRender();
    },
    invalidate() { list?.invalidate(); text.invalidate(); },
    dispose() { disposed = true; clearInterval(tick); },
  };
  return component;
}
