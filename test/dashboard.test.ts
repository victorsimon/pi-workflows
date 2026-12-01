import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth, stripTerminalSequences, type TUI } from '@earendil-works/pi-tui';
import type { Theme } from '@earendil-works/pi-coding-agent';
import { createDashboard, elapsed, safeText, usageText, type RunRecord } from '../src/dashboard.ts';

const run = (id = 'w1'): RunRecord => ({ id, status: 'running', provider: 'test', model: '模型😀', startedAt: Date.now(), activity: 'read' });
function panel(t: TestContext, runs: RunRecord[]) {
  let renders = 0, closed = 0;
  const cancelled: string[] = [];
  let prefix = '';
  const backgrounds: string[] = [];
  const foregrounds: string[] = [];
  const theme = {
    fg: (color: string, text: string) => { foregrounds.push(color); return prefix + text; },
    bg: (color: string, text: string) => { backgrounds.push(color); return text; },
  } as unknown as Theme;
  const terminal = { rows: 25 };
  const tui = { terminal, requestRender: () => { renders++; } } as unknown as TUI;
  const kb = new KeybindingsManager(TUI_KEYBINDINGS, {
    'tui.select.up': 'k', 'tui.select.down': 'j', 'tui.select.confirm': 'space', 'tui.select.cancel': 'q',
    'tui.select.pageUp': 'p', 'tui.select.pageDown': 'n',
  });
  const component = createDashboard(() => runs, id => cancelled.push(id), tui, theme, kb, () => { closed++; });
  t.after(() => component.dispose());
  return {
    component, tui, cancelled, backgrounds, foregrounds, renders: () => renders, closed: () => closed,
    render: (width = 120) => component.render(width),
    text: () => component.render(140).join('\n'),
    press: (key: string) => component.handleInput(key),
    themeChange: () => { prefix = 'NEW '; component.invalidate(); },
    resize: (rows: number) => { terminal.rows = rows; },
  };
}

test('unknown usage is distinct from a final reported zero and tiny costs do not round to free', () => {
  assert.match(usageText(), /no disponible/);
  const usage = { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0, final: true };
  assert.match(usageText(usage), /Σ0.*USD 0 \(final Pi\)/);
  assert.match(usageText({ ...usage, cost: 0.00000001 }), /0\.00000001/);
  assert.match(usageText({ ...usage, cost: undefined, final: false }), /USD — \(parcial\)/);
});

test('elapsed time freezes on completion and never goes negative', () => {
  const record = { ...run(), startedAt: 1_000 };
  assert.equal(elapsed(record, 4_500), '3s');
  record.finishedAt = 3_500;
  assert.equal(elapsed(record, 99_000), '2s');
  assert.equal(elapsed({ ...record, startedAt: 9_000 }, 1), '0s');
});

test('keyboard navigation uses injected bindings; closing and declining cancellation do not cancel', t => {
  const p = panel(t, [run('w1'), run('w2')]);
  p.render();
  p.press('j'); p.render();
  p.press('c');
  assert.match(p.text(), /¿Cancelar w1/);
  p.press('q');
  assert.equal(p.cancelled.length, 0);
  p.press('c'); p.press(' ');
  assert.deepEqual(p.cancelled, ['w1']);
  p.press('q');
  assert.equal(p.closed(), 1);
  p.press('c');
  assert.deepEqual(p.cancelled, ['w1']);
});

test('finished nodes cannot be cancelled; results can be scrolled with bounded viewport', t => {
  const record = { ...run(), status: 'completed' as const, finishedAt: Date.now(), result: Array.from({ length: 100 }, (_, i) => `result line ${i}`).join('\n') };
  const p = panel(t, [record]);
  p.render(); p.press('c');
  assert.doesNotMatch(p.text(), /¿Cancelar/);
  p.press(' ');
  assert.match(p.text(), /result line 0/);
  p.press('n');
  assert.doesNotMatch(p.text(), /result line 0\n/);
  assert.ok(p.render().length <= Math.floor(p.tui.terminal.rows * 0.9));
  p.press('q'); p.press('q');
  assert.equal(p.closed(), 1);
  assert.equal(p.cancelled.length, 0);
});

test('narrow widths, wide characters, resizing and theme invalidation stay within terminal bounds', t => {
  const p = panel(t, [run()]);
  for (const width of [1, 2, 10, 40, 120]) {
    assert.ok(p.render(width).every(line => visibleWidth(line) <= width));
    p.press(' ');
    assert.ok(p.render(width).every(line => visibleWidth(line) <= width));
    p.press('q');
  }
  p.themeChange();
  assert.match(p.text(), /NEW ─ Workflows/);
  p.resize(3);
  assert.ok(p.render(30).length <= 3);
  assert.match(p.render(120).join('\n'), /Amplía la terminal/);
});

test('untrusted terminal sequences and hidden direction controls cannot escape into the dashboard', t => {
  const hostile = '\x1b[2J\x1b]52;c;c2VjcmV0\x07visible\u202eevil\x00';
  assert.equal(safeText(hostile), 'visibleevil ');
  const p = panel(t, [{ ...run(), model: hostile, error: hostile, result: hostile }]);
  assert.doesNotMatch(p.text(), /\x1b\[2J|\x1b\]52|\x07|\u202e|\x00/);
  p.press(' ');
  assert.doesNotMatch(p.text(), /\x1b\[2J|\x1b\]52|\x07|\u202e|\x00/);
});

test('panel has a complete frame, opaque padded surface and a stable near-full-height layout', t => {
  const p = panel(t, [run()]);
  const lines = p.render(100).map(stripTerminalSequences);
  assert.match(lines[0]!, /^╭.*Workflows.*╮$/);
  assert.match(lines.at(-1)!, /^╰─+╯$/);
  assert.ok(lines.slice(1, -1).every(line => /^[│├].*[│┤]$/.test(line)));
  assert.ok(lines.every(line => visibleWidth(line) === 100));
  assert.equal(lines.length, Math.floor(p.tui.terminal.rows * 0.9));
  assert.equal(p.backgrounds.filter(color => color === 'customMessageBg').length, lines.length);
  assert.ok(p.backgrounds.includes('selectedBg'));
  assert.match(lines.join('\n'), /cerrar — el trabajo continúa/);
});

test('fixed headers and values line up; state has both text and semantic color', t => {
  const p = panel(t, [
    run('w1'),
    { ...run('w2'), status: 'completed', finishedAt: Date.now() },
    { ...run('w3'), status: 'failed', finishedAt: Date.now() },
  ]);
  const lines = p.render(120).map(stripTerminalSequences);
  const header = lines.find(line => line.includes('NODO') && line.includes('ESTADO'))!;
  assert.match(header, /TIEMPO.*TOKENS.*COSTE USD/);
  for (const [id, state] of [['w1/n1', 'ejecutando'], ['w2/n1', 'completado'], ['w3/n1', 'fallido']]) {
    const line = lines.find(value => value.includes(id))!;
    assert.equal(line.indexOf(id), header.indexOf('NODO'));
    assert.equal(line.indexOf(state), header.indexOf('ESTADO'));
  }
  for (const color of ['success', 'error', 'warning']) assert.ok(p.foregrounds.includes(color));
  p.press(' ');
  const detail = p.render(120).map(stripTerminalSequences);
  assert.match(detail.join('\n'), /DETALLE/);
  assert.ok(detail.every(line => visibleWidth(line) === 120));
});

test('pending DAG nodes are not counted as active execution', t => {
  const p = panel(t, [run('w1/a'), { ...run('w1/b'), status: 'pending' }]);
  assert.match(p.text(), /1 activos · 1 pendientes/);
});

test('panel refresh timer is disposed when closed and never cancels execution', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const p = panel(t, [run()]);
  p.render();
  t.mock.timers.tick(1_000);
  assert.equal(p.renders(), 2);
  p.press('q');
  t.mock.timers.tick(2_000);
  assert.equal(p.renders(), 2);
  assert.equal(p.cancelled.length, 0);
});
