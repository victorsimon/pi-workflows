import type { ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import { ScrollView, Text, truncateToWidth, type KeybindingsManager, type TUI } from '@earendil-works/pi-tui';
import { safeText } from './dashboard.ts';
import type { PublicationProposal } from './publication.ts';

type View = { title: string; summary?: string[]; detail: string; detailLabel?: string; yes?: string; no?: string };
const no = 'No guardar';
const overlayOptions = { width: '95%' as const };

export function createWorkflowDialog(view: View, signal: AbortSignal | undefined, tui: TUI, theme: Theme, kb: KeybindingsManager, done: (accepted: boolean) => void) {
  const choices = [view.no ?? no, view.detailLabel ?? 'Ver detalle', view.yes ?? 'Sí · guardar'];
  const text = new Text(safeText(view.detail), 0, 0);
  const scroll = new ScrollView(text, { scrollbar: 'hidden', overscroll: 'contain' });
  let detail = !view.yes, selected = 0, ended = false, selectable = false;
  const dispose = () => { ended = true; signal?.removeEventListener('abort', abort); };
  const finish = (accepted: boolean) => { if (!ended) { dispose(); done(accepted && !signal?.aborted); } };
  const abort = () => finish(false);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) queueMicrotask(abort);
  const key = (action: Parameters<KeybindingsManager['getKeys']>[0]) => kb.getKeys(action).join('/') || '—';
  return {
    capturesViewportInput: true,
    render(width: number): string[] {
      const height = Math.max(1, Math.floor(tui.terminal.rows * 0.9));
      const fit = (line: string) => theme.bg('customMessageBg', truncateToWidth(line, Math.max(1, width), '…', true));
      const title = theme.fg('accent', detail && view.yes ? view.detailLabel ?? 'Detalle' : safeText(view.title));
      selectable = !detail && height >= 6 && width >= 18;
      if (detail) {
        const lines = scroll.render(Math.max(1, width));
        scroll.updateLayout(lines.length, Math.max(0, height - 2), () => tui.requestRender());
        return [title, ...lines.slice(scroll.scrollTop, scroll.scrollTop + scroll.viewportHeight), theme.fg('dim', `${key('tui.select.pageUp')}/${key('tui.select.pageDown')} scroll · ${key('tui.select.cancel')} volver`)].slice(0, height).map(fit);
      }
      if (!selectable) return [title, 'Amplía la terminal.', `${key('tui.select.cancel')} cancela`].slice(0, height).map(fit);
      return [title, ...safeText(view.summary?.join('\n') ?? '').split('\n').slice(0, height - 5), ...choices.map((choice, i) => `${i === selected ? '› ' : '  '}${safeText(choice)}`), theme.fg('dim', `${key('tui.select.confirm')} elige · ${key('tui.select.cancel')} cancela`)].map(fit);
    },
    handleInput(data: string): void {
      if (ended) return;
      if (signal?.aborted) { finish(false); return; }
      if (kb.matches(data, 'tui.select.cancel')) {
        if (!detail || !view.yes) { finish(false); return; }
        detail = false; selected = 0;
      } else if (detail) {
        if (kb.matches(data, 'tui.select.up')) scroll.scrollBy(-1);
        else if (kb.matches(data, 'tui.select.down')) scroll.scrollBy(1);
        else if (kb.matches(data, 'tui.select.pageUp')) scroll.scrollBy(-scroll.viewportHeight);
        else if (kb.matches(data, 'tui.select.pageDown')) scroll.scrollBy(scroll.viewportHeight);
        else if (kb.matches(data, 'tui.select.confirm') && !view.yes) { finish(false); return; }
      } else if (selectable && Math.floor(tui.terminal.rows * 0.9) >= 6 && (tui.terminal.columns ?? 18) >= 18) {
        if (kb.matches(data, 'tui.select.up')) selected = Math.max(0, selected - 1);
        else if (kb.matches(data, 'tui.select.down')) selected = Math.min(choices.length - 1, selected + 1);
        else if (kb.matches(data, 'tui.select.confirm')) {
          if (selected !== 1) { finish(selected === 2); return; }
          detail = true; scroll.scrollToStart();
        }
      }
      tui.requestRender();
    },
    invalidate() { text.invalidate(); },
    dispose,
  };
}

export async function showWorkflowText(ctx: ExtensionContext, title: string, detail: string): Promise<void> {
  if (ctx.mode !== 'tui' || !ctx.hasUI) return;
  await ctx.ui.custom<boolean>((tui, theme, kb, done) => createWorkflowDialog({ title, detail }, undefined, tui, theme, kb, done), { overlay: true, overlayOptions, blocked: { kind: 'question', message: title } });
}

export async function workflowDecision(ctx: ExtensionContext, view: View, signal?: AbortSignal): Promise<boolean> {
  if (ctx.mode !== 'tui' || !ctx.hasUI || signal?.aborted) return false;
  const timeout = AbortSignal.timeout(120_000);
  const gate = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const accepted = await ctx.ui.custom<boolean>((tui, theme, kb, done) => createWorkflowDialog(view, gate, tui, theme, kb, done), { overlay: true, overlayOptions, blocked: { kind: 'permission', message: view.title } });
  return accepted === true && !gate.aborted;
}

export function confirmPublication(ctx: ExtensionContext, proposal: PublicationProposal, bytes: Buffer, signal?: AbortSignal): Promise<boolean> {
  const { paths, base, verification, ...evidence } = proposal;
  return workflowDecision(ctx, {
    title: 'Guardar este parche',
    summary: [`Verificación: ${verification.status} · ${paths.length} rutas`, `Base: ${base.slice(0, 12)} · no modifica tu rama`, paths.join(', ')],
    detailLabel: 'Ver diff', yes: 'Sí · guardar', no,
    detail: `${bytes.toString('utf8')}\n\nBase: ${base}\nRutas: ${paths.join(', ')}\nVerificación: ${JSON.stringify(verification)}\nEvidencia: ${JSON.stringify(evidence)}`,
  }, signal);
}
