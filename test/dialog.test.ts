import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visibleWidth } from '@earendil-works/pi-tui';
import { createWorkflowDialog } from '../src/dialog.ts';
import { dialogKeys, dialogTheme, dialogTui } from './fixtures/dialog.ts';

const down = '\x1b[B', enter = '\r', esc = '\x1b';
const view = {
  title: 'Guardar este parche', summary: ['passed · 3 rutas', 'Base: 123abc', 'a.ts, b.ts, c.ts'],
  yes: 'Sí · guardar', detailLabel: 'Ver diff', detail: 'diff --git\n\x1b[31m' + 'cambio grande\n'.repeat(60) + 'FIN_DEL_DIFF',
};
function fixture(rows: number, signal?: AbortSignal) {
  const results: boolean[] = [];
  const tui = { ...dialogTui, terminal: { ...dialogTui.terminal, rows } };
  const dialog = createWorkflowDialog(view, signal, tui, dialogTheme, dialogKeys, accepted => results.push(accepted));
  return { dialog, results, render(width = 26) { return dialog.render(width).join('\n'); } };
}

test('short terminals show all options and Enter defaults to no', () => {
  const f = fixture(8);
  const lines = f.dialog.render(24);
  assert.ok(lines.length <= 8 && lines.every(line => visibleWidth(line) <= 24));
  assert.match(lines.map(line => line.trimEnd()).join('\n'), /› No guardar\n  Ver diff\n  Sí · guardar/);
  assert.doesNotMatch(lines.join('\n'), /diff --git/);
  f.dialog.handleInput(enter); assert.deepEqual(f.results, [false]);
});

test('diff scrolls to the end and returning selects no; only explicit yes can publish', () => {
  const f = fixture(9); f.render();
  for (const key of [down, enter]) f.dialog.handleInput(key);
  const detail = f.render(); assert.match(detail, /diff --git/); assert.doesNotMatch(detail, /Sí · guardar|\x1b\[31m/);
  for (let n = 0; n < 20; n++) f.dialog.handleInput('\x1b[6~');
  assert.match(f.render(), /FIN_DEL_DIFF/);
  f.dialog.handleInput(esc); assert.match(f.render(), /› No guardar/);
  for (const key of [down, down, enter]) f.dialog.handleInput(key);
  assert.deepEqual(f.results, [true]);
});

test('shrink, abort and Escape cannot accidentally approve a publication', () => {
  const small = fixture(5); small.render();
  for (const key of [down, down, enter, esc]) small.dialog.handleInput(key);
  assert.deepEqual(small.results, [false]);
  const controller = new AbortController(); const f = fixture(12, controller.signal); f.render();
  for (const key of [down, enter]) f.dialog.handleInput(key);
  controller.abort(); f.dialog.handleInput(enter);
  assert.deepEqual(f.results, [false]);
});
