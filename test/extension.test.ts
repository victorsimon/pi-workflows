import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, statSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import type { ExtensionAPI, ExtensionToolContext, Theme } from '@earendil-works/pi-coding-agent';
import { KeybindingsManager, TUI_KEYBINDINGS, type Component, type TUI } from '@earendil-works/pi-tui';
import type { AgentOptions, AgentResult, runAgent } from '../src/agent.ts';
import workflows from '../src/index.ts';
import { WriteWorkspace } from '../src/workspace.ts';
import { EvidenceStore } from '../src/evidence.ts';
import { CheckRunner, type CheckSpec } from '../src/checks.ts';
import { loadHistory } from '../src/history.ts';
import { totalUsage } from '../src/usage.ts';
import { withInputDelivery } from './fixtures/input-delivery.ts';
import { mockDialog } from './fixtures/dialog.ts';
import { profilePreference, saveProfilePreferences } from '../src/profile-preferences.ts';

const theme = { fg: (_color: string, value: string) => value, bg: (_color: string, value: string) => value } as unknown as Theme;
const completed: AgentResult = { text: 'Verified file locations.', tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, total: 17 }, cost: 0.001 };
function harness(t: TestContext, delegate?: typeof runAgent, deliverInputs = true) {
  const evidence: string[] = [];
  const historyRoot = mkdtempSync(join(tmpdir(), 'pi-workflows-history-test-'));
  const create = EvidenceStore.create;
  t.mock.method(EvidenceStore, 'create', async (bytes: number, directory?: string) => { const store = await create(bytes, directory); evidence.push(store.directory); return store; });
  const events: Record<string, (...args: any[]) => any> = {};
  let tool: any, graph: any, resultTool: any, autoTool: any, command: any, shortcut: any;
  let editorText = '';
  let models: any[] = [{ provider: 'test', id: 'selected-model', reasoning: true, cost: { input: 1, output: 2 } }];
  let select: (options: string[], title?: string) => string | undefined | Promise<string | undefined> = options => options[0];
  let budgetSelect: (options: string[]) => string | undefined = options => options[0];
  const selections: { title: string; options: string[] }[] = [];
  let editor: (prefill: string) => string | undefined | Promise<string | undefined> = prefill => prefill;
  let confirm: (details: string) => boolean | Promise<boolean> = () => true;
  const dialogs: string[] = [];
  let widget: Component | undefined;
  let panel: (Component & { dispose?: () => void }) | undefined;
  let finishPanel: (() => void) | undefined;
  let session = 'session-a';
  let renders = 0;
  const notifications: string[] = [];
  const documents: string[] = [];
  const customDialog = mockDialog((_title, detail) => { dialogs.push('confirm'); return confirm(detail); }, (_title, body) => notifications.push(body));
  const tui = { terminal: { rows: 30 }, requestRender: () => { renders++; } } as unknown as TUI;
  const kb = new KeybindingsManager(TUI_KEYBINDINGS);
  const ctx = {
    cwd: '/test/project', mode: 'tui', hasUI: true, model: { provider: 'test', id: 'selected-model' },
    sessionManager: { getSessionId: () => session },
    isProjectTrusted: () => true,
    modelRegistry: { getAvailable: () => models, find: (provider: string, id: string) => models.find(model => model.provider === provider && model.id === id) },
    waitForIdle: () => { throw new Error('Dashboard must not wait for idle.'); },
    abort: () => { throw new Error('Dashboard must not abort the parent.'); },
    ui: {
      notify: (value: string) => notifications.push(value),
      select: (title: string, options: string[]) => { dialogs.push('select'); selections.push({ title, options: [...options] }); return title.startsWith('¿Activar límites de presupuesto?') ? budgetSelect(options) : select(options, title); },
      editor: (_title: string, prefill: string) => { dialogs.push('editor'); return editor(prefill); },
      confirm: (_title: string, details: string) => {
        dialogs.push('confirm');
        const path = details.split('\n').find(line => line.endsWith('/plan.md'));
        if (path) documents.push(path);
        return confirm(details);
      },
      setEditorText: (text: string) => { editorText = text; },
      setWidget: (_key: string, factory: any) => { widget = factory?.(tui, theme); },
      custom: (factory: any, options: any) => options?.blocked ? customDialog(factory, options) : new Promise<void>(resolve => {
        const done = () => { panel?.dispose?.(); panel = undefined; resolve(); };
        finishPanel = done;
        panel = factory(tui, theme, kb, done);
      }),
    },
  } as unknown as ExtensionToolContext;
  workflows({
    on: (name: string, handler: (...args: any[]) => any) => { events[name] = handler; },
    registerTool: (definition: any) => {
      if (definition.name === 'workflow_agent') tool = definition;
      else if (definition.name === 'workflow_run') graph = definition;
      else if (definition.name === 'workflow_result') resultTool = definition;
      else if (definition.name === 'workflow_auto') autoTool = definition;
      else assert.fail(`Unexpected tool: ${definition.name}`);
    },
    registerCommand: (name: string, definition: any) => { assert.equal(name, 'workflow'); command = definition; },
    registerShortcut: (key: string, definition: any) => { assert.equal(key, 'ctrl+alt+w'); shortcut = definition; },
  } as unknown as ExtensionAPI, delegate && deliverInputs ? withInputDelivery(delegate) : delegate, historyRoot);
  const documentPath = () => documents.at(-1)!;
  t.after(async () => { await events.session_shutdown!({}, ctx); finishPanel?.(); for (const path of documents) rmSync(dirname(path), { recursive: true, force: true }); for (const directory of evidence) rmSync(directory, { recursive: true, force: true }); rmSync(historyRoot, { recursive: true, force: true }); });
  return {
    tool, graph, resultTool, autoTool, documentPath, editorText: () => editorText, events, ctx, notifications, dialogs, selections, evidence, historyRoot,
    setModels: (value: any[]) => { models = value; },
    setSelect: (value: typeof select) => { select = value; },
    setBudget: (value: typeof budgetSelect) => { budgetSelect = value; },
    setEditor: (value: typeof editor) => { editor = value; },
    setConfirm: (value: typeof confirm) => { confirm = value; },
    command: (args = '') => command.handler(args, ctx), shortcut: () => shortcut.handler(ctx),
    panelText: (width = 140) => panel?.render(width).join('\n') ?? '',
    async readNotices() {
      const pending = command.handler('', ctx); panel!.handleInput!('a');
      const content = panel!.render(140).join('\n');
      panel!.handleInput!('\x1b'); panel!.handleInput!('\x1b'); await pending;
      return content;
    },
    widgetText: () => widget?.render(140).join('\n') ?? '',
    press: (key: string) => panel?.handleInput?.(key),
    switchSession: (id: string) => { session = id; },
    renderCount: () => renders,
  };
}

const turn = () => new Promise<void>(resolve => setImmediate(resolve));

test('campaign commands retain the TUI boundary and cannot grant headless authority', async t => {
  const h = harness(t);
  for (const mode of ['rpc', 'print', 'json']) {
    (h.ctx as any).mode = mode;
    await assert.rejects(() => h.command('campaign new 10'), /owner Pi TUI/);
  }
  assert.equal(h.graph.parameters.properties.campaign, undefined);
  assert.equal(h.autoTool.parameters.properties.campaign, undefined);
});

test('declined campaign authorization launches no work and concurrent campaign dialogs are rejected', async t => {
  let delegates = 0;
  const h = harness(t, async () => { delegates++; return completed; });
  h.setConfirm(() => false);
  await h.command('campaign new 12');
  assert.equal(delegates, 0);
  assert.ok(!h.notifications.some(text => text.startsWith('Assisted campaign campaign-')));
  let release!: (text: string | undefined) => void;
  h.setEditor(() => new Promise(resolve => { release = resolve; }));
  const pending = h.command('campaign new 12');
  await turn();
  await h.command('campaign new 3');
  assert.match(h.notifications.at(-1)!, /operation is active/);
  release(undefined); await pending;
  assert.equal(delegates, 0);
});

test('campaign authorization cannot survive a session-tree change during its editor', async t => {
  const h = harness(t);
  h.setEditor(async prefill => { await h.events.session_tree!({}, h.ctx); return prefill; });
  await h.command('campaign new 3');
  assert.ok(!h.notifications.some(text => text.startsWith('Assisted campaign campaign-')));
});

test('registers sequential bounded delegation and a dashboard command/shortcut', t => {
  const h = harness(t);
  assert.equal(h.tool.name, 'workflow_agent');
  assert.equal(h.tool.executionMode, 'sequential');
  assert.equal(h.tool.parameters.additionalProperties, false);
  assert.equal(h.tool.parameters.properties.task.maxLength, 16_000);
  assert.equal(h.tool.parameters.properties.timeoutSeconds.maximum, 600);
  assert.match(h.tool.description, /not a background workflow/);
  assert.match(h.tool.description, /not confined/);
});

test('workflow tool errors enter the dashboard without rendering tool transcript blocks', async t => {
  const h = harness(t);
  h.events.tool_result!({ toolName: 'workflow_run', isError: true, content: [{ type: 'text', text: 'Host evidence failed' }] }, h.ctx);
  h.events.tool_result!({ toolName: 'read', isError: true, content: [{ type: 'text', text: 'Unrelated error' }] }, h.ctx);
  const notices = await h.readNotices();
  assert.match(notices, /Host evidence failed/);
  assert.doesNotMatch(notices, /Unrelated error/);
  assert.equal(h.notifications.length, 0);
  for (const tool of [h.tool, h.graph, h.resultTool, h.autoTool]) {
    assert.equal(tool.renderShell, 'self');
    assert.deepEqual(tool.renderCall().render(80), []);
    assert.deepEqual(tool.renderResult().render(80), []);
  }
});

test('successful delegation returns usage once and dashboard totals do not add the session total again', async t => {
  let captured!: AgentOptions;
  const h = harness(t, async options => {
    captured = options;
    options.onEvent?.({ type: 'started' });
    options.onProgress?.('read');
    options.onEvent?.({ type: 'usage', usage: { tokens: completed.tokens, cost: completed.cost, final: false } });
    options.onEvent?.({ type: 'usage', usage: { tokens: completed.tokens, cost: completed.cost, final: false } });
    return completed;
  });
  const updates: any[] = [];
  const result = await h.tool.execute('test', { task: 'PRIVATE PROMPT must not appear in table.', timeoutSeconds: 42 }, undefined, (update: any) => updates.push(update), h.ctx);
  assert.equal(captured.provider, 'test');
  assert.equal(captured.model, 'selected-model');
  assert.equal(captured.cwd, h.ctx.cwd);
  assert.equal(captured.timeoutMs, 42_000);
  assert.equal(result.content[0].text, completed.text);
  assert.equal(result.details.state, 'completed');
  assert.equal(result.usage.totalTokens, 17);
  assert.equal(result.usage.cost.total, 0.001);
  assert.equal(updates[0].content[0].text, 'Delegated agent: read');
  assert.match(h.widgetText(), /completado.*Σ17/);
  const viewing = h.command();
  assert.match(h.panelText(), /Σ17/);
  assert.doesNotMatch(h.panelText(), /Σ34|PRIVATE PROMPT/);
  h.press('\r');
  assert.match(h.panelText(), /Verified file locations/);
  h.press('\x1b'); h.press('\x1b');
  await viewing;
});

test('oversize output is inspectable through its private full-result path', async t => {
  const text = 'long result\n'.repeat(5_000);
  const h = harness(t, async () => ({ ...completed, text }));
  const result = await h.tool.execute('test', { task: 'Explore.' }, undefined, undefined, h.ctx);
  const file = result.details.fullOutputPath;
  t.after(() => rmSync(dirname(file), { recursive: true, force: true }));
  assert.equal(result.details.truncated, true);
  assert.ok(result.content[0].text.length < text.length);
  assert.equal(readFileSync(file, 'utf8'), text);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const viewing = h.command();
  h.press('\r');
  assert.match(h.panelText(), /Resultado completo:/);
  assert.ok(h.panelText().includes(file));
  h.press('\x1b'); h.press('\x1b');
  await viewing;
});

test('opening and closing the dashboard while busy does not cancel, wait for idle or start another model', async t => {
  let captured!: AgentOptions;
  let finish!: (result: AgentResult) => void;
  let calls = 0;
  const h = harness(t, options => {
    calls++; captured = options;
    options.onEvent?.({ type: 'started' });
    return new Promise(resolve => { finish = resolve; });
  });
  const pending = h.tool.execute('test', { task: 'Explore.' }, undefined, undefined, h.ctx);
  await turn();
  const viewing = h.shortcut();
  assert.match(h.panelText(), /ejecutando/);
  assert.match(h.panelText(), /tokens —/);
  h.press('\x1b'); await viewing;
  assert.equal(captured.signal?.aborted, false);
  assert.equal(calls, 1);
  finish(completed);
  await pending;
});

test('explicit dashboard cancellation remains cancelling until the process cleanup completes', async t => {
  let captured!: AgentOptions;
  let finish!: () => void;
  const h = harness(t, options => {
    captured = options;
    options.onEvent?.({ type: 'started' });
    return new Promise((_resolve, reject) => {
      options.signal!.addEventListener('abort', () => {
        options.onEvent?.({ type: 'cleanup', outcome: 'cancelled', error: 'cancelled' });
        finish = () => reject(options.signal!.reason);
      }, { once: true });
    });
  });
  const pending = h.tool.execute('test', { task: 'Explore.' }, undefined, undefined, h.ctx);
  const rejected = assert.rejects(() => pending, /cancelled from workflow dashboard/);
  await turn();
  const viewing = h.command();
  h.panelText();
  h.press('c');
  assert.equal(captured.signal?.aborted, false);
  assert.match(h.panelText(), /¿Cancelar/);
  h.press('\r');
  assert.match(h.widgetText(), /cancelando/);
  assert.match(h.panelText(), /cancelando/);
  finish(); await rejected;
  assert.match(h.panelText(), /cancelado/);
  h.press('\r');
  assert.match(h.panelText(), /cancelled from workflow dashboard/);
  h.press('\x1b'); h.press('\x1b'); await viewing;
});

test('timeouts retain provisional usage and errors; late events cannot overwrite terminal state', async t => {
  let captured!: AgentOptions;
  const h = harness(t, async options => {
    captured = options;
    options.onEvent?.({ type: 'usage', usage: { tokens: completed.tokens, cost: completed.cost, final: false } });
    options.onEvent?.({ type: 'cleanup', outcome: 'timed_out', error: 'Agent deadline exceeded.' });
    throw new Error('Agent deadline exceeded.');
  });
  await assert.rejects(() => h.tool.execute('test', { task: 'Explore.' }, undefined, undefined, h.ctx), /deadline/);
  captured.onEvent?.({ type: 'started' });
  captured.onEvent?.({ type: 'usage', usage: { tokens: { ...completed.tokens, total: 999 }, final: true } });
  const viewing = h.command();
  assert.match(h.panelText(), /timeout/);
  assert.match(h.panelText(), /Σ17.*parcial/);
  assert.doesNotMatch(h.panelText(), /999/);
  h.press('\r'); assert.match(h.panelText(), /deadline exceeded/);
  h.press('\x1b'); h.press('\x1b'); await viewing;
});

for (const event of ['session_tree', 'session_shutdown']) {
  test(`${event} clears widget/history, closes the panel and cancels active work`, async t => {
    let signal!: AbortSignal;
    let calls = 0;
    const h = harness(t, async options => {
      if (++calls > 1) return completed;
      signal = options.signal!;
      return new Promise<AgentResult>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    const pending = h.tool.execute('first', { task: 'Explore.' }, undefined, undefined, h.ctx);
    const cancelled = assert.rejects(() => pending, /cancelled by session change/);
    await turn();
    const viewing = h.command();
    await assert.rejects(() => h.tool.execute('second', { task: 'Explore.' }, undefined, undefined, h.ctx), /already running/);
    await h.events[event]!({}, h.ctx);
    await cancelled; await viewing;
    assert.equal(signal.aborted, true);
    assert.doesNotMatch(h.widgetText(), /w1\/n1|cancelado/);
    const empty = h.command();
    assert.match(h.panelText(), /Sin delegaciones/);
    h.press('\x1b'); await empty;
    const result = await h.tool.execute('third', { task: 'Explore.' }, undefined, undefined, h.ctx);
    assert.equal(result.details.state, 'completed');
  });
}

test('dashboard never exposes history from another session or working directory', async t => {
  const h = harness(t, async () => completed);
  await h.tool.execute('first', { task: 'Explore.' }, undefined, undefined, h.ctx);
  h.switchSession('session-b');
  let viewing = h.command();
  assert.match(h.panelText(), /Sin delegaciones/);
  h.press('\x1b'); await viewing;
  await h.tool.execute('second', { task: 'Explore.' }, undefined, undefined, h.ctx);
  (h.ctx as { cwd: string }).cwd = '/other/project';
  viewing = h.command();
  assert.match(h.panelText(), /Sin delegaciones/);
  h.press('\x1b'); await viewing;
});

test('recent history is bounded and totals explicitly cover retained runs only', async t => {
  const h = harness(t, async () => completed);
  for (let n = 0; n < 51; n++) await h.tool.execute(`test-${n}`, { task: 'Explore.' }, undefined, undefined, h.ctx);
  const viewing = h.command();
  assert.match(h.panelText(), /50 workflows.*50 nodos retenidos.*Σ850/);
  assert.doesNotMatch(h.panelText(), /Σ867/);
  h.press('\x1b'); await viewing;
});

test('headless delegation still works and dashboard does not attempt TUI calls in RPC mode', async t => {
  const h = harness(t, async () => completed);
  (h.ctx as { mode: string }).mode = 'rpc';
  await h.tool.execute('test', { task: 'Explore.' }, undefined, undefined, h.ctx);
  assert.equal(h.widgetText(), '');
  await h.command();
  assert.match(h.notifications[0]!, /requires Pi TUI/);
});

const workflow = {
  title: 'Explore then synthesize', concurrency: 2,
  nodes: [
    { id: 'a', title: 'Explore A', task: 'Explore A.', expectedResult: 'Findings A.', dependsOn: [] },
    { id: 'b', title: 'Explore B', task: 'Explore B.', expectedResult: 'Findings B.', dependsOn: [] },
    { id: 'merge', title: 'Synthesize', task: 'Synthesize only dependency findings.', expectedResult: 'Final summary.', dependsOn: ['a', 'b'] },
  ],
};

test('workflow accepts the proposed DAG as-is and cannot start before documented model/effort approval', async t => {
  const calls: AgentOptions[] = [];
  const h = harness(t, async options => {
    calls.push(options);
    options.onEvent?.({ type: 'configured', provider: options.provider, model: options.model, effort: options.effort! });
    options.onEvent?.({ type: 'started' });
    return { ...completed, text: options.task.startsWith('Synthesize') ? 'FINAL_SUMMARY' : 'PRIVATE_INTERMEDIATE' };
  });
  h.setModels([
    { provider: 'test', id: 'selected-model', reasoning: true, cost: { input: 1, output: 2 } },
    { provider: 'test', id: 'alternative', reasoning: true, cost: { input: 0.5, output: 1 } },
  ]);
  h.setSelect(options => options[0]!.startsWith('1. ') ? options[1] : options[0]);
  const proposed = { ...workflow, defaultEffort: 'medium', nodes: workflow.nodes.map((node, i) => ({ ...node, reasoning: { level: i === 0 ? 'high' : 'medium', reason: 'Explicit proposed reasoning need.' }, ...(i === 0 ? { effort: 'high' } : {}) })) };
  h.setEditor(() => assert.fail('The DAG must not open a JSON editor.'));
  let approve!: (value: boolean) => void;
  h.setConfirm(details => {
    assert.match(details, /\.md/);
    const markdown = readFileSync(h.documentPath(), 'utf8'); assert.match(markdown, /alternative/); assert.match(markdown, /high/);
    return new Promise(resolve => { approve = resolve; });
  });
  const pending = h.graph.execute('graph', proposed, undefined, undefined, h.ctx);
  for (let i = 0; i < 200 && !approve; i++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.deepEqual(h.dialogs, ['select', 'select', 'select', 'select', 'select', 'confirm']);
  assert.equal(calls.length, 0);
  await assert.rejects(() => h.tool.execute('other', { task: 'Explore.' }, undefined, undefined, h.ctx), /already running/);
  (h.ctx as { model: unknown }).model = { provider: 'other', id: 'changed-after-proposal' };
  approve(true);
  const result = await pending;
  assert.equal(result.details.state, 'completed');
  assert.equal(result.usage.totalTokens, 51);
  assert.ok(calls.every(options => options.model === 'alternative' && options.provider === 'test'));
  assert.deepEqual(calls.map(options => options.effort).sort(), ['high', 'medium', 'medium']);
  assert.match(calls[2]!.task, /PRIVATE_INTERMEDIATE/);
  assert.doesNotMatch(result.content[0].text, /PRIVATE_INTERMEDIATE/);
  assert.match(result.content[0].text, /FINAL_SUMMARY/);
  assert.equal(result.details.nodes[0].effectiveEffort, 'high');
  const viewing = h.command();
  assert.match(h.panelText(), /1 workflows.*3 nodos retenidos/);
  h.press('\r');
  assert.match(h.panelText(), /Dependencias: a, b/);
  assert.match(h.panelText(), /medium\/medium/);
  h.press('\x1b'); h.press('\x1b'); await viewing;
});

for (const step of ['select', 'effort', 'confirm'] as const) {
  test(`cancelling workflow ${step} launches no nodes and releases the execution slot`, async t => {
    let calls = 0;
    const h = harness(t, async () => { calls++; return completed; });
    if (step === 'select') h.setSelect(() => undefined);
    if (step === 'effort') h.setSelect((options, title) => title!.startsWith('Effort') ? undefined : options[0]);
    if (step === 'confirm') h.setConfirm(() => false);
    const result = await h.graph.execute('graph', workflow, undefined, undefined, h.ctx);
    assert.equal(result.details.state, 'cancelled');
    assert.equal(calls, 0);
    await h.tool.execute('single', { task: 'Explore.' }, undefined, undefined, h.ctx);
    assert.equal(calls, 1);
  });
}

test('invalid graph or unsupported effort never launches nodes; no headless approved flag exists', async t => {
  let calls = 0;
  const h = harness(t, async () => { calls++; return completed; });
  await assert.rejects(() => h.graph.execute('cycle', { ...workflow, nodes: [{ ...workflow.nodes[0], dependsOn: ['a'] }] }, undefined, undefined, h.ctx), /cycle/);
  h.setModels([{ provider: 'test', id: 'selected-model', reasoning: false, cost: { input: 0, output: 0 } }]);
  h.setSelect(options => options[0]!.startsWith('1. ') ? options[0] : 'high');
  await assert.rejects(() => h.graph.execute('effort', { ...workflow, defaultEffort: 'high' }, undefined, undefined, h.ctx), /Unsupported effort/);
  assert.ok(!h.dialogs.includes('confirm'));
  (h.ctx as { mode: string }).mode = 'print';
  await assert.rejects(() => h.graph.execute('headless', { ...workflow, approved: true }, undefined, undefined, h.ctx), /interactive Pi TUI approval/);
  assert.equal(calls, 0);
});

test('session shutdown during proposal cannot launch nodes even if the selector returns late', async t => {
  let calls = 0;
  let finish!: (value: string) => void;
  let text = '';
  const h = harness(t, async () => { calls++; return completed; });
  h.setSelect(options => { text = options[0]!; return new Promise(resolve => { finish = resolve; }); });
  const pending = h.graph.execute('graph', workflow, undefined, undefined, h.ctx);
  const cancelled = assert.rejects(() => pending, /session change/);
  for (let i = 0; i < 200 && !finish; i++) await new Promise(resolve => setTimeout(resolve, 2));
  await h.events.session_shutdown!({}, h.ctx);
  finish(text);
  await cancelled;
  assert.equal(calls, 0);
  assert.ok(!h.dialogs.includes('confirm'));
});

test('a model becoming unavailable blocks pending nodes instead of switching silently', async t => {
  let calls = 0;
  const h = harness(t, async () => {
    calls++;
    h.setModels([]);
    return completed;
  });
  const input = { ...workflow, concurrency: 1, nodes: [workflow.nodes[0], { ...workflow.nodes[2], dependsOn: ['a'] }] };
  const result = await h.graph.execute('graph', input, undefined, undefined, h.ctx);
  assert.equal(calls, 1);
  assert.equal(result.isError, true);
  assert.equal(result.details.nodes[1].state, 'blocked');
  assert.match(result.content[0].text, /unavailable or unauthenticated/);
});

test('a failed branch retains partial spend once, blocks descendants and preserves independent results', async t => {
  const calls: string[] = [];
  const h = harness(t, async options => {
    calls.push(options.task);
    if (options.task.startsWith('Explore A')) {
      options.onEvent?.({ type: 'usage', usage: { tokens: completed.tokens, cost: completed.cost, final: false } });
      options.onEvent?.({ type: 'cleanup', outcome: 'failed', error: 'A failed.' });
      throw new Error('A failed.');
    }
    return { ...completed, text: 'INDEPENDENT_RESULT' };
  });
  const result = await h.graph.execute('graph', workflow, undefined, undefined, h.ctx);
  assert.equal(result.isError, true);
  assert.equal(result.details.nodes[2].state, 'blocked');
  assert.equal(result.details.nodes[1].state, 'completed');
  assert.equal(calls.length, 2);
  assert.equal(result.usage.totalTokens, 34);
  assert.equal(result.usage.cost.total, 0.002);
  assert.equal(result.details.usageComplete, false);
});

test('workflow cancellation closes active children and prevents pending launches', { timeout: 10000 }, async t => {
  const controller = new AbortController();
  let calls = 0;
  let finish!: () => void;
  let started!: () => void; const ready = new Promise<void>(resolve => { started = resolve; });
  const h = harness(t, options => {
    calls++; started();
    options.onEvent?.({ type: 'started' });
    return new Promise((_resolve, reject) => options.signal!.addEventListener('abort', () => {
      options.onEvent?.({ type: 'cleanup', outcome: 'cancelled' });
      finish = () => reject(options.signal!.reason);
    }, { once: true }));
  });
  const pending = h.graph.execute('graph', { ...workflow, concurrency: 1 }, controller.signal, undefined, h.ctx);
  await ready;
  assert.equal(calls, 1);
  const viewing = h.command(); h.panelText(); h.press('c'); h.press('\r');
  assert.match(h.panelText(), /cancelando/);
  finish();
  const result = await pending;
  assert.equal(result.details.state, 'cancelled');
  assert.equal(calls, 1);
  assert.ok(result.details.nodes.every((node: any) => node.state === 'cancelled'));
  h.press('\x1b'); await viewing;
});

for (const [limits, text, telemetry, pattern] of [
  [{ maxTokens: 10 }, 'small', true, /token budget/],
  [{ maxReportedCostUSD: 0.0005 }, 'small', true, /Reported cost/],
  [{ maxResultBytesPerNode: 10, maxResultBytesTotal: 20 }, 'é'.repeat(6), false, /result byte/],
] as const) {
  test(`workflow stops globally before another launch when ${JSON.stringify(limits)} is reached`, async t => {
    let calls = 0;
    const h = harness(t, async options => {
      calls++;
      if (telemetry) options.onEvent?.({ type: 'usage', usage: { tokens: completed.tokens, cost: completed.cost, final: false } });
      return { ...completed, text };
    });
    h.setBudget(options => options[1]);
    const result = await h.graph.execute('budget', { ...workflow, concurrency: 1, limits }, undefined, undefined, h.ctx);
    assert.equal(result.details.state, 'budget_exceeded');
    assert.equal(result.isError, true);
    assert.equal(calls, 1);
    assert.equal(result.details.budget.launched, 1);
    assert.match(result.details.budget.reason, pattern);
    assert.match(h.widgetText(), /límite/);
  });
}

test('global duration budget aborts an active delegate and waits for its cleanup', async t => {
  let closed = false, calls = 0;
  const h = harness(t, options => {
    calls++;
    return new Promise((_resolve, reject) => {
      const alive = setTimeout(() => {}, 2_000);
      options.signal!.addEventListener('abort', () => {
        clearTimeout(alive);
        setTimeout(() => { closed = true; reject(options.signal!.reason); }, 10);
      }, { once: true });
    });
  });
  const result = await h.graph.execute('budget', { ...workflow, concurrency: 1, limits: { maxDurationSeconds: 1 } }, undefined, undefined, h.ctx);
  assert.equal(result.details.state, 'budget_exceeded');
  assert.equal(calls, 1);
  assert.equal(closed, true);
});

function writerRepository(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pi-workflow-writer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false', '-c', 'user.name=Workflow Test', '-c', 'user.email=workflow@example.invalid', '-C', root, ...args], { env, encoding: 'utf8' }).trim();
  git('init', '-q'); writeFileSync(join(root, 'file.txt'), 'old\n'); git('add', 'file.txt'); git('commit', '-qm', 'base');
  return { root, git };
}
const writerPlan = { title: 'Scoped writer', nodes: [{ id: 'write', title: 'Writer', task: 'Propose a small update.', expectedResult: 'JSON changes for the approved file.', dependsOn: [], mode: 'write', writePaths: ['file.txt'] }] };

test('writer publishes only a separately approved patch, with original branch/index/files untouched', async t => {
  const f = writerRepository(t);
  let directory = '';
  const h = harness(t, async options => {
    directory = options.cwd;
    assert.notEqual(directory, f.root);
    assert.match(options.task, /READ-ONLY tools/);
    assert.equal(readFileSync(join(directory, 'file.txt'), 'utf8'), 'old\n');
    return { ...completed, text: '{"changes":[{"path":"file.txt","content":"new\\n"}]}' };
  });
  (h.ctx as { cwd: string }).cwd = f.root;
  let confirmations = 0;
  h.setConfirm(details => { confirmations++; assert.match(confirmations === 1 ? readFileSync(h.documentPath(), 'utf8') : details, confirmations === 1 ? /ESCRITOR ÚNICO/ : /diff --git/); return true; });
  const result = await h.graph.execute('writer', writerPlan, undefined, undefined, h.ctx);
  assert.equal(result.details.state, 'unverified');
  assert.equal(confirmations, 2);
  assert.equal(result.details.verification.status, 'unverified');
  assert.equal(result.isError, true);
  assert.equal(result.details.patch.state, 'ready_for_manual_integration');
  const patch = result.details.patch.path;
  t.after(() => rmSync(dirname(patch), { recursive: true, force: true }));
  assert.match(readFileSync(patch, 'utf8'), /\+new/);
  assert.equal(statSync(patch).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(f.root, 'file.txt'), 'utf8'), 'old\n');
  assert.throws(() => statSync(directory), { code: 'ENOENT' });
  assert.equal((f.git('worktree', 'list', '--porcelain').match(/^worktree /gm) ?? []).length, 1);
});

test('declining patch publication never publishes or integrates it', async t => {
  const f = writerRepository(t);
  const h = harness(t, async () => ({ ...completed, text: '{"changes":[{"path":"file.txt","content":"new"}]}' }));
  (h.ctx as { cwd: string }).cwd = f.root;
  let confirmations = 0;
  h.setConfirm(() => ++confirmations === 1);
  const result = await h.graph.execute('writer', writerPlan, undefined, undefined, h.ctx);
  assert.equal(result.details.patch.state, 'declined');
  assert.equal(result.details.state, 'cancelled');
  assert.equal(result.details.nodes[0].state, 'cancelled');
  assert.equal(result.details.patch.path, undefined);
  assert.equal(readFileSync(join(f.root, 'file.txt'), 'utf8'), 'old\n');
});

test('writer stays in review until publication, not completed merely because the model finished', async t => {
  const f = writerRepository(t);
  const h = harness(t, async () => ({ ...completed, text: '{"changes":[{"path":"file.txt","content":"new"}]}' }));
  (h.ctx as { cwd: string }).cwd = f.root;
  let confirm!: (value: boolean) => void;
  let reviewing!: () => void;
  const ready = new Promise<void>(resolve => { reviewing = resolve; });
  let count = 0;
  h.setConfirm(() => ++count === 1 ? true : new Promise(resolve => { confirm = resolve; reviewing(); }));
  const pending = h.graph.execute('writer', writerPlan, undefined, undefined, h.ctx);
  await ready;
  assert.match(h.widgetText(), /revisión/);
  assert.doesNotMatch(h.widgetText(), /completado/);
  confirm(true);
  const result = await pending;
  t.after(() => rmSync(dirname(result.details.patch.path), { recursive: true, force: true }));
  assert.equal(result.details.nodes[0].state, 'unverified');
  assert.match(h.widgetText(), /no verificado/);
});

test('patch generation failures cannot leave the writer marked completed', async t => {
  const f = writerRepository(t);
  const h = harness(t, async () => ({ ...completed, text: '{"changes":[{"path":"file.txt","content":"new"}]}' }));
  (h.ctx as { cwd: string }).cwd = f.root;
  t.mock.method(WriteWorkspace.prototype, 'patch', async () => { throw new Error('Simulated patch generation failure.'); });
  const result = await h.graph.execute('writer', writerPlan, undefined, undefined, h.ctx);
  assert.equal(result.details.state, 'failed');
  assert.match(result.content[0].text, /patch generation failure/);
  assert.match(h.widgetText(), /fallido/);
  assert.doesNotMatch(h.widgetText(), /completado/);
  assert.equal(readFileSync(join(f.root, 'file.txt'), 'utf8'), 'old\n');
});

test('cleanup failure is visible on the writer rather than a completed status', async t => {
  const f = writerRepository(t);
  const h = harness(t, async () => ({ ...completed, text: '{"changes":[{"path":"file.txt","content":"new"}]}' }));
  (h.ctx as { cwd: string }).cwd = f.root;
  let confirmations = 0;
  h.setConfirm(() => ++confirmations === 1);
  let workspace!: WriteWorkspace;
  const dispose = WriteWorkspace.prototype.dispose;
  t.mock.method(WriteWorkspace.prototype, 'dispose', async function(this: WriteWorkspace) { workspace = this; throw new Error('Simulated cleanup failure.'); });
  try {
    await assert.rejects(() => h.graph.execute('writer', writerPlan, undefined, undefined, h.ctx), /cleanup failure/);
    assert.match(h.widgetText(), /fallido/);
    assert.doesNotMatch(h.widgetText(), /completado/);
  } finally { t.mock.restoreAll(); if (workspace) await dispose.call(workspace); }
});

test('malicious out-of-scope writer proposals fail without modifying source or publishing a patch', async t => {
  const f = writerRepository(t);
  let directory = '';
  const h = harness(t, async options => {
    directory = options.cwd;
    return { ...completed, text: '{"changes":[{"path":"other.txt","content":"evil"}]}' };
  });
  (h.ctx as { cwd: string }).cwd = f.root;
  const result = await h.graph.execute('writer', writerPlan, undefined, undefined, h.ctx);
  assert.equal(result.details.state, 'failed');
  assert.equal(result.details.patch.state, 'not_published');
  assert.equal(result.details.patch.path, undefined);
  assert.equal(readFileSync(join(f.root, 'file.txt'), 'utf8'), 'old\n');
  assert.throws(() => statSync(directory), { code: 'ENOENT' });
});

test('writer refuses an untrusted or dirty repository before any delegate is launched', async t => {
  const f = writerRepository(t);
  let calls = 0;
  const h = harness(t, async () => { calls++; return completed; });
  (h.ctx as { cwd: string }).cwd = f.root;
  (h.ctx as { isProjectTrusted: () => boolean }).isProjectTrusted = () => false;
  await assert.rejects(() => h.graph.execute('writer', writerPlan, undefined, undefined, h.ctx), /trusted project/);
  (h.ctx as { isProjectTrusted: () => boolean }).isProjectTrusted = () => true;
  writeFileSync(join(f.root, 'file.txt'), 'local edit');
  await assert.rejects(() => h.graph.execute('writer', writerPlan, undefined, undefined, h.ctx), /unchanged canonical HEAD/);
  assert.equal(calls, 0);
});

function fakeChecks(t: TestContext, passed = true, badSnapshot = false, operation?: (this: CheckRunner, input: string, hash: string) => ReturnType<CheckRunner['run']>) {
  t.mock.method(CheckRunner, 'prepare', async (specs: CheckSpec[]) => new CheckRunner(specs.map(spec => ({ ...spec, imageId: 'sha256:' + 'a'.repeat(64) })), {}, mkdtempSync(join(tmpdir(), 'pi-check-config-'))));
  t.mock.method(CheckRunner.prototype, 'run', async function(this: CheckRunner, input: string, hash: string) {
    if (operation) return operation.call(this, input, hash);
    assert.equal(readFileSync(join(input, 'file.txt'), 'utf8'), 'new');
    assert.throws(() => statSync(join(input, '.git')), { code: 'ENOENT' });
    return this.checks.map(check => ({ id: check.id, imageId: check.imageId, argv: check.argv, status: passed ? 'passed' as const : 'failed' as const, exitCode: passed ? 0 : 1, cleanup: true, snapshotHash: badSnapshot ? 'wrong' : hash, output: Buffer.from('host check output'), durationMs: 1, container: 'fake' }));
  });
}
const verifiedPlan = {
  ...writerPlan,
  nodes: [...writerPlan.nodes, { id: 'review', title: 'Independent review', task: 'Review evidence.', expectedResult: 'Review JSON.', dependsOn: ['write'], mode: 'review' }],
  checks: [{ id: 'test', image: 'local:test', argv: ['/bin/sh', '-c', 'test "$(cat file.txt)" = new'] }],
};
function reviewFrom(task: string, verdict = 'pass', badRefs = false) {
  const context = JSON.parse(task.split('Required evidence: ')[1]!.split('\n')[0]!);
  return JSON.stringify({ verdict, evidenceRefs: badRefs ? ['invented@123'] : context.map((item: any) => item.ref), findings: verdict === 'pass' ? [] : ['Rejected by reviewer.'] });
}

test('declared host checks plus independent review bind exact artifacts and snapshot before verified publication', async t => {
  const f = writerRepository(t);
  const h = harness(t, async options => ({ ...completed, text: options.task.startsWith('WRITER') ? '{"changes":[{"path":"file.txt","content":"new"}]}' : reviewFrom(options.task) }));
  fakeChecks(t);
  (h.ctx as { cwd: string }).cwd = f.root;
  const result = await h.graph.execute('verified', verifiedPlan, undefined, undefined, h.ctx);
  assert.equal(result.details.state, 'completed');
  assert.equal(result.details.verification.status, 'passed');
  assert.equal(result.details.verification.reviewer, 'review');
  const manifest = JSON.parse(readFileSync(result.details.evidence.manifestPath, 'utf8'));
  assert.equal(manifest.complete, true);
  assert.equal(manifest.report.verification.status, 'passed');
  assert.equal(manifest.report.patch.sha256, manifest.artifacts.find((item: any) => item.id === 'diff').sha256);
  assert.ok(manifest.artifacts.some((item: any) => item.kind === 'events'));
  assert.ok(manifest.artifacts.some((item: any) => item.kind === 'check-output'));
  assert.equal(readFileSync(join(f.root, 'file.txt'), 'utf8'), 'old\n');
  t.after(() => rmSync(dirname(result.details.patch.path), { recursive: true, force: true }));
});

for (const failure of ['checks', 'review', 'json', 'refs', 'snapshot-fact'] as const) {
  test(`${failure} cannot produce a verified change or publish a patch`, async t => {
    const f = writerRepository(t);
    let reviews = 0;
    const h = harness(t, async options => {
      if (options.task.startsWith('WRITER')) return { ...completed, text: '{"changes":[{"path":"file.txt","content":"new"}]}' };
      reviews++;
      return { ...completed, text: failure === 'json' ? 'not JSON' : reviewFrom(options.task, failure === 'review' ? 'fail' : 'pass', failure === 'refs') };
    });
    fakeChecks(t, failure !== 'checks', failure === 'snapshot-fact');
    (h.ctx as { cwd: string }).cwd = f.root;
    const result = await h.graph.execute('invalid-proof', verifiedPlan, undefined, undefined, h.ctx);
    assert.equal(result.details.state, 'failed');
    assert.equal(result.details.verification.status, 'failed');
    assert.equal(result.details.patch.path, undefined);
    assert.equal(result.isError, true);
    assert.equal(reviews, failure === 'checks' || failure === 'snapshot-fact' ? 0 : 1);
  });
}

test('changing the tested snapshot after the review invalidates verification', async t => {
  const f = writerRepository(t);
  const h = harness(t, async options => {
    if (options.task.startsWith('WRITER')) return { ...completed, text: '{"changes":[{"path":"file.txt","content":"new"}]}' };
    writeFileSync(join(options.cwd, 'file.txt'), 'changed after check');
    return { ...completed, text: reviewFrom(options.task) };
  });
  fakeChecks(t); (h.ctx as { cwd: string }).cwd = f.root;
  await assert.rejects(() => h.graph.execute('stale', verifiedPlan, undefined, undefined, h.ctx), /snapshot changed/);
  const manifest = JSON.parse(readFileSync(join(h.evidence[0]!, 'manifest.json'), 'utf8'));
  assert.equal(manifest.report.verification.status, 'failed');
  assert.equal(readFileSync(join(f.root, 'file.txt'), 'utf8'), 'old\n');
});

test('modified evidence cannot be promoted by an otherwise positive review', async t => {
  const f = writerRepository(t);
  const h = harness(t, async options => {
    if (options.task.startsWith('WRITER')) return { ...completed, text: '{"changes":[{"path":"file.txt","content":"new"}]}' };
    const context = JSON.parse(options.task.split('Required evidence: ')[1]!.split('\n')[0]!);
    writeFileSync(context[0].path, 'modified evidence');
    return { ...completed, text: reviewFrom(options.task) };
  });
  fakeChecks(t); (h.ctx as { cwd: string }).cwd = f.root;
  await assert.rejects(() => h.graph.execute('tampered', verifiedPlan, undefined, undefined, h.ctx), /Evidence incomplete|Evidence changed/);
  const manifest = JSON.parse(readFileSync(join(h.evidence[0]!, 'manifest.json'), 'utf8'));
  assert.equal(manifest.complete, false);
  assert.equal(manifest.report.verification.status, 'failed');
  assert.match(h.widgetText(), /verificación: failed/);
  assert.equal(readFileSync(join(f.root, 'file.txt'), 'utf8'), 'old\n');
});

test('invalid output JSON fails the producer, preserves its usage/artifact, and blocks its consumer', async t => {
  let calls = 0;
  const h = harness(t, async () => { calls++; return { ...completed, text: 'invalid JSON' }; });
  const input = { ...workflow, nodes: [
    { ...workflow.nodes[0], outputContract: { fields: [{ name: 'count', type: 'number' }] } },
    { ...workflow.nodes[2], dependsOn: ['a'] },
  ] };
  const result = await h.graph.execute('contract', input, undefined, undefined, h.ctx);
  assert.equal(calls, 1);
  assert.equal(result.details.nodes[0].state, 'failed');
  assert.equal(result.details.nodes[1].state, 'blocked');
  assert.equal(result.usage.totalTokens, 17);
  const manifest = JSON.parse(readFileSync(result.details.evidence.manifestPath, 'utf8'));
  assert.equal(manifest.artifacts.find((item: any) => item.kind === 'result').bytes, Buffer.byteLength('invalid JSON'));
});

for (const missing of ['tests', 'review'] as const) {
  test(`missing ${missing} cannot be promoted by a positive model verdict`, async t => {
    const f = writerRepository(t);
    const h = harness(t, async options => ({ ...completed, text: options.task.startsWith('WRITER') ? '{"changes":[{"path":"file.txt","content":"new"}]}' : reviewFrom(options.task) }));
    fakeChecks(t); (h.ctx as { cwd: string }).cwd = f.root;
    const input = missing === 'tests' ? { ...verifiedPlan, checks: undefined } : { ...verifiedPlan, nodes: writerPlan.nodes };
    const result = await h.graph.execute('missing-proof', input, undefined, undefined, h.ctx);
    assert.equal(result.details.state, 'unverified');
    assert.equal(result.details.verification.status, 'unverified');
    assert.equal(result.isError, true);
    t.after(() => rmSync(dirname(result.details.patch.path), { recursive: true, force: true }));
  });
}

test('unavailable isolated runner rejects before confirmation, with no unsafe fallback or model calls', async t => {
  const f = writerRepository(t);
  let calls = 0;
  const h = harness(t, async () => { calls++; return completed; });
  (h.ctx as { cwd: string }).cwd = f.root;
  t.mock.method(CheckRunner, 'prepare', async () => { throw new Error('Docker isolation unavailable.'); });
  await assert.rejects(() => h.graph.execute('no-runner', verifiedPlan, undefined, undefined, h.ctx), /isolation unavailable/);
  assert.equal(calls, 0);
  assert.ok(!h.dialogs.includes('confirm'));
});

test('budget abort still produces bounded error/event evidence without retaining the rejected result', async t => {
  const h = harness(t, async options => {
    options.onEvent?.({ type: 'usage', usage: { tokens: completed.tokens, cost: completed.cost, final: false } });
    return completed;
  });
  h.setBudget(options => options[1]);
  const result = await h.graph.execute('abort-evidence', { ...workflow, concurrency: 1, limits: { maxTokens: 1 } }, undefined, undefined, h.ctx);
  const manifest = JSON.parse(readFileSync(result.details.evidence.manifestPath, 'utf8'));
  assert.equal(manifest.complete, true);
  assert.equal(manifest.report.state, 'budget_exceeded');
  assert.ok(manifest.artifacts.some((item: any) => item.kind === 'events'));
  assert.ok(!manifest.artifacts.some((item: any) => item.kind === 'result'));
});

test('reload/new session restores confirmed DAG history without new agents or usage replay', async t => {
  let calls = 0;
  const h = harness(t, async () => { calls++; return completed; });
  const result = await h.graph.execute('persistent', workflow, undefined, undefined, h.ctx);
  assert.equal(calls, 3);
  assert.match(result.details.runId, /^run-/);
  h.switchSession('new-session');
  assert.equal(await h.events.session_start!({ reason: 'new' }, h.ctx), undefined);
  assert.equal(calls, 3);
  const viewing = h.command();
  assert.match(h.panelText(), /Σ51/);
  assert.doesNotMatch(h.panelText(), /Σ102/);
  h.press('\r');
  assert.match(h.panelText(), /Confirmed saved run/);
  assert.ok(h.panelText().includes(result.details.runId));
  h.press('\x1b'); h.press('\x1b'); await viewing;
  await h.events.session_start!({ reason: 'reload' }, h.ctx);
  assert.equal(calls, 3);
  assert.match(h.widgetText(), /Confirmed saved run/);
});

test('writer intents are durable before delegation/application/publication; saved diff is the approved patch', async t => {
  const f = writerRepository(t);
  let directory = '';
  const h = harness(t, async () => {
    directory = h.evidence[0]!;
    const checkpoint = JSON.parse(readFileSync(join(directory, 'checkpoint.json'), 'utf8'));
    assert.equal(checkpoint.stage, 'delegation-reserved');
    assert.equal(checkpoint.report.budget.launched, 1);
    assert.ok(checkpoint.report.nodes[0].workspace);
    return { ...completed, text: '{"changes":[{"path":"file.txt","content":"new"}]}' };
  });
  (h.ctx as { cwd: string }).cwd = f.root;
  const apply = WriteWorkspace.prototype.apply;
  t.mock.method(WriteWorkspace.prototype, 'apply', async function(this: WriteWorkspace, ...args: Parameters<typeof apply>) {
    assert.equal(JSON.parse(readFileSync(join(directory, 'checkpoint.json'), 'utf8')).stage, 'before-applying');
    return apply.call(this, ...args);
  });
  let confirmations = 0;
  h.setConfirm(() => {
    if (++confirmations === 2) assert.equal(JSON.parse(readFileSync(join(directory, 'checkpoint.json'), 'utf8')).stage, 'publication-offer');
    return true;
  });
  const result = await h.graph.execute('intent', writerPlan, undefined, undefined, h.ctx);
  assert.equal(result.details.patch.path, join(directory, 'diff.patch'));
  assert.ok(statSync(join(directory, 'commit.json')).isFile());
  assert.equal(readFileSync(join(f.root, 'file.txt'), 'utf8'), 'old\n');
});

test('snapshot export failure removes check input even when no container operation starts', async t => {
  const f = writerRepository(t);
  const h = harness(t, async () => ({ ...completed, text: '{"changes":[{"path":"file.txt","content":"new"}]}' }));
  fakeChecks(t); (h.ctx as { cwd: string }).cwd = f.root;
  const snapshot = WriteWorkspace.prototype.snapshot;
  t.mock.method(WriteWorkspace.prototype, 'snapshot', async function(this: WriteWorkspace, ...args: Parameters<typeof snapshot>) {
    const result = await snapshot.call(this, ...args);
    if (args[2]) throw new Error('Export interrupted after copy');
    return result;
  });
  const result = await h.graph.execute('export-failure', verifiedPlan, undefined, undefined, h.ctx);
  assert.equal(result.details.state, 'failed');
  assert.throws(() => statSync(join(h.evidence[0]!, 'check-input')), { code: 'ENOENT' });
  assert.equal(readFileSync(join(f.root, 'file.txt'), 'utf8'), 'old\n');
});

test('runner cleanup failure is committed as failed, never a successful saved writer', async t => {
  const f = writerRepository(t);
  const h = harness(t, async options => ({ ...completed, text: options.task.startsWith('WRITER') ? '{"changes":[{"path":"file.txt","content":"new"}]}' : reviewFrom(options.task) }));
  fakeChecks(t); (h.ctx as { cwd: string }).cwd = f.root;
  const dispose = CheckRunner.prototype.dispose;
  t.mock.method(CheckRunner.prototype, 'dispose', async function(this: CheckRunner) { await dispose.call(this); throw new Error('Runner cleanup uncertain'); });
  await assert.rejects(() => h.graph.execute('cleanup-failure', verifiedPlan, undefined, undefined, h.ctx), /Runner cleanup uncertain/);
  const manifest = JSON.parse(readFileSync(join(h.evidence[0]!, 'manifest.json'), 'utf8'));
  assert.equal(manifest.report.state, 'failed');
  assert.equal(manifest.report.verification.status, 'failed');
  assert.equal(manifest.report.nodes.find((node: any) => node.mode === 'write').status, 'failed');
  assert.ok(statSync(join(h.evidence[0]!, 'commit.json')).isFile());
});

const dynamicWorkflow = {
  title: 'Dynamic correction', defaultEffort: 'off', concurrency: 1, maxRevisions: 1, limits: { maxAgents: 8 },
  nodes: [
    { id: 'read', title: 'Reader', task: 'OLD', expectedResult: 'Text.', dependsOn: [] },
    { id: 'discover', title: 'Discovery', task: 'DISCOVER', expectedResult: 'Text.', dependsOn: [] },
    { id: 'planner', title: 'Planner', task: 'Propose a correction.', expectedResult: 'Revision JSON.', dependsOn: ['discover'], mode: 'plan' },
    { id: 'final', title: 'Final', task: 'FINAL', expectedResult: 'Summary.', dependsOn: ['planner', 'read'] },
  ],
};
const correction = () => JSON.stringify({ addNodes: [], replaceNodes: [{ ...dynamicWorkflow.nodes[0], task: 'NEW', reasoning: { level: 'low', reason: 'Correct the read finding.' } }] });

test('dynamic run versions plans, keeps invalidated attempts and costs, restores every confirmed attempt', async t => {
  const calls: string[] = []; let revisionApproved = false;
  const h = harness(t, async options => {
    calls.push(options.task);
    if (options.task.startsWith('DAG REVISION')) return { ...completed, text: correction() };
    if (options.task.startsWith('NEW')) { assert.equal(revisionApproved, true); return { ...completed, text: 'NEW_RESULT' }; }
    if (options.task.startsWith('FINAL')) { assert.match(options.task, /NEW_RESULT/); assert.doesNotMatch(options.task, /OLD_RESULT/); }
    return { ...completed, text: options.task.startsWith('OLD') ? 'OLD_RESULT' : 'DISCOVERY' };
  });
  let confirmations = 0;
  h.setConfirm(details => { if (++confirmations === 2) { assert.equal(calls.length, 3); assert.match(details, /Invalidación transitiva: read, final/); revisionApproved = true; } return true; });
  const result = await h.graph.execute('dynamic', dynamicWorkflow, undefined, undefined, h.ctx);
  assert.equal(result.details.state, 'completed'); assert.equal(result.details.planVersion, 2);
  assert.equal(result.details.budget.launched, 5); assert.equal(result.usage.totalTokens, 85);
  const directory = result.details.evidence.directory;
  assert.equal(readFileSync(join(directory, 'node-read-v1-result.txt'), 'utf8'), 'OLD_RESULT');
  assert.equal(readFileSync(join(directory, 'node-read-v2-result.txt'), 'utf8'), 'NEW_RESULT');
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
  assert.equal(manifest.report.nodes.length, 6);
  assert.equal(manifest.report.nodes.find((node: any) => node.attemptId === 'read-v1').validity, 'invalidated');
  const restored = await loadHistory(h.historyRoot, h.ctx.cwd);
  assert.deepEqual(restored.warnings, []); assert.equal(restored.runs[0]!.length, 6);
  assert.equal(totalUsage(restored.runs[0]!.map(record => record.usage))!.tokens.total, 85);
  assert.equal(new Set(restored.runs[0]!.map(record => record.id)).size, 6);
});

test('rejecting a generated revision cannot launch its correction or reset accounting', async t => {
  const calls: string[] = [];
  const h = harness(t, async options => { calls.push(options.task); return { ...completed, text: options.task.startsWith('DAG REVISION') ? correction() : 'OLD_RESULT' }; });
  let confirmations = 0; h.setConfirm(() => ++confirmations === 1);
  const result = await h.graph.execute('declined-revision', dynamicWorkflow, undefined, undefined, h.ctx);
  assert.equal(result.isError, true); assert.equal(result.details.planVersion, 1); assert.equal(calls.length, 3);
  assert.equal(result.details.budget.launched, 3); assert.equal(result.usage.totalTokens, 51);
  assert.throws(() => statSync(join(result.details.evidence.directory, 'plan-v2.json')), { code: 'ENOENT' });
});

test('revision approval time does not extend the original execution deadline', async t => {
  let calls = 0;
  const h = harness(t, async options => { calls++; return { ...completed, text: options.task.startsWith('DAG REVISION') ? correction() : 'OLD_RESULT' }; });
  let confirmations = 0;
  h.setConfirm(async () => { if (++confirmations === 2) await new Promise(resolve => setTimeout(resolve, 1100)); return true; });
  const result = await h.graph.execute('revision-deadline', { ...dynamicWorkflow, limits: { maxAgents: 8, maxDurationSeconds: 1 } }, undefined, undefined, h.ctx);
  assert.equal(result.details.state, 'budget_exceeded'); assert.equal(calls, 3); assert.equal(result.details.planVersion, 1);
});

test('revision updates a pending writer only within its scope and executes it once', async t => {
  const f = writerRepository(t); let writers = 0;
  const writer = { ...writerPlan.nodes[0]!, dependsOn: ['planner'] };
  const h = harness(t, async options => {
    if (options.task.startsWith('DAG REVISION')) return { ...completed, text: JSON.stringify({ addNodes: [], replaceNodes: [{ ...writer, task: 'Updated pending writer task.', reasoning: { level: 'low', reason: 'Small scoped update.' } }] }) };
    writers++; assert.match(options.task, /Updated pending writer/);
    return { ...completed, text: '{"changes":[{"path":"file.txt","content":"new"}]}' };
  });
  (h.ctx as { cwd: string }).cwd = f.root;
  const result = await h.graph.execute('dynamic-writer', { title: 'Dynamic scoped writer', maxRevisions: 1, limits: { maxAgents: 3 }, nodes: [
    { id: 'planner', title: 'Planner', task: 'Propose writer refinement.', expectedResult: 'Revision JSON.', dependsOn: [], mode: 'plan' }, writer,
  ] }, undefined, undefined, h.ctx);
  assert.equal(writers, 1); assert.equal(result.details.planVersion, 2);
  assert.equal(result.details.state, 'unverified'); assert.equal(result.details.budget.launched, 2);
  assert.equal(readFileSync(join(f.root, 'file.txt'), 'utf8'), 'old\n');
  assert.equal(result.details.patch.state, 'ready_for_manual_integration');
});

const multiWriterPlan = {
  title: 'Two isolated writers and combined verification', limits: { maxAgents: 3 },
  nodes: [writerPlan.nodes[0]!, { ...writerPlan.nodes[0]!, id: 'second', title: 'Second writer', writePaths: ['other.txt'] },
    { ...verifiedPlan.nodes[1]!, dependsOn: ['write', 'second'] }],
  checks: [{ id: 'compatibility', image: 'alpine:latest', argv: ['/bin/sh', '-c', 'test "$(cat file.txt)" = new || test "$(cat other.txt)" = new'] }],
};
for (const scenario of ['pass', 'incompatible', 'no-tests', 'no-review', 'decline', 'tamper'] as const) {
  test(`multiple writers: ${scenario}; combined proof/publication cannot reuse individual success`, async t => {
    const f = writerRepository(t); writeFileSync(join(f.root, 'other.txt'), 'old\n'); f.git('add', 'other.txt'); f.git('commit', '-qm', 'Second file');
    const roots: string[] = []; let reviews = 0, checks = 0;
    const h = harness(t, async options => {
      if (options.task.startsWith('WRITER')) {
        roots.push(options.cwd);
        assert.equal(readFileSync(join(options.cwd, 'file.txt'), 'utf8'), 'old\n');
        assert.equal(readFileSync(join(options.cwd, 'other.txt'), 'utf8'), 'old\n');
        const path = options.task.includes('["other.txt"]') ? 'other.txt' : 'file.txt';
        return { ...completed, text: JSON.stringify({ changes: [{ path, content: 'new' }] }) };
      }
      reviews++; assert.ok(!roots.includes(options.cwd));
      assert.equal(readFileSync(join(options.cwd, 'file.txt'), 'utf8'), 'new');
      assert.equal(readFileSync(join(options.cwd, 'other.txt'), 'utf8'), 'new');
      assert.match(options.task, /compatibility of ALL integrated writers/);
      if (scenario === 'tamper') writeFileSync(join(options.cwd, 'other.txt'), 'mutated');
      return { ...completed, text: reviewFrom(options.task) };
    });
    fakeChecks(t, true, false, async function(this: CheckRunner, input: string, hash: string) {
      checks++;
      assert.equal(readFileSync(join(input, 'file.txt'), 'utf8'), checks === 2 ? 'old\n' : 'new');
      assert.equal(readFileSync(join(input, 'other.txt'), 'utf8'), checks === 1 ? 'old\n' : 'new');
      const pass = scenario !== 'incompatible' || checks < 3;
      return this.checks.map(check => ({ id: check.id, imageId: check.imageId, argv: check.argv, status: pass ? 'passed' as const : 'failed' as const, exitCode: pass ? 0 : 1, cleanup: true, snapshotHash: hash, output: Buffer.from(pass ? 'pass' : 'incompatible together'), durationMs: 1, container: 'fake' }));
    });
    (h.ctx as { cwd: string }).cwd = f.root;
    if (scenario === 'decline') { let n = 0; h.setConfirm(() => ++n === 1); }
    const input = { ...multiWriterPlan, ...(scenario === 'no-tests' ? { checks: undefined } : {}), ...(scenario === 'no-review' ? { nodes: multiWriterPlan.nodes.slice(0, 2) } : {}) };
    if (scenario === 'tamper') await assert.rejects(() => h.graph.execute('multi', input, undefined, undefined, h.ctx), /snapshot changed/);
    else {
      const result = await h.graph.execute('multi', input, undefined, undefined, h.ctx);
      assert.equal(result.details.budget.launched, scenario === 'incompatible' || scenario === 'no-review' ? 2 : 3);
      assert.equal(result.details.state, scenario === 'pass' ? 'completed' : scenario === 'incompatible' ? 'failed' : scenario === 'decline' ? 'cancelled' : 'unverified');
      assert.equal(result.details.verification.status, scenario === 'pass' || scenario === 'decline' ? 'passed' : scenario === 'incompatible' ? 'failed' : 'unverified');
      if (scenario === 'incompatible' || scenario === 'decline') assert.equal(result.details.patch.path, undefined);
      else { const diff = readFileSync(result.details.patch.path, 'utf8'); assert.match(diff, /a\/file.txt/); assert.match(diff, /a\/other.txt/); }
      const manifest = JSON.parse(readFileSync(result.details.evidence.manifestPath, 'utf8'));
      const integration = JSON.parse(readFileSync(manifest.artifacts.find((a: any) => a.id === 'integration').path, 'utf8'));
      assert.equal(integration.steps.length, 2); assert.equal(integration.steps[0].afterHash, integration.steps[1].beforeHash);
      assert.equal(new Set(manifest.report.nodes.filter((n: any) => n.mode === 'write').map((n: any) => n.integrationWorkspace)).size, 1);
      const restored = await loadHistory(h.historyRoot, f.root, result.details.runId); assert.deepEqual(restored.warnings, []);
      assert.equal(restored.runs[0]!.filter(n => n.mode === 'write' && n.integrationWorkspace).length, 2);
    }
    assert.equal(checks, scenario === 'no-tests' ? 0 : 3); assert.equal(reviews, scenario === 'incompatible' || scenario === 'no-review' ? 0 : 1);
    assert.equal(new Set(roots).size, 2);
    assert.equal(readFileSync(join(f.root, 'file.txt'), 'utf8'), 'old\n'); assert.equal(readFileSync(join(f.root, 'other.txt'), 'utf8'), 'old\n');
    assert.equal(f.git('status', '--porcelain'), ''); assert.equal((f.git('worktree', 'list', '--porcelain').match(/^worktree /gm) ?? []).length, 1);
  });
}

test('four writers at the supported bound check four private trees plus one combined tree', async t => {
  const f = writerRepository(t); let checks = 0;
  const nodes = ['one','two','three','four'].map(id => ({ ...writerPlan.nodes[0]!, id, title: id, writePaths: [`${id}.txt`] }));
  const h = harness(t, async options => {
    if (!options.task.startsWith('WRITER')) { for (const node of nodes) assert.equal(readFileSync(join(options.cwd, node.writePaths[0]!), 'utf8'), 'new'); return { ...completed, text: reviewFrom(options.task) }; }
    const path = JSON.parse(options.task.split('Approved exact paths: ')[1]!.split('. Do not')[0]!)[0];
    return { ...completed, text: JSON.stringify({ changes: [{ path, content: 'new' }] }) };
  });
  fakeChecks(t, true, false, async function(this: CheckRunner, _input, hash) { checks++; return this.checks.map(check => ({ id: check.id, imageId: check.imageId, argv: check.argv, status: 'passed', exitCode: 0, cleanup: true, snapshotHash: hash, output: Buffer.from('pass'), durationMs: 1, container: 'fake' })); });
  (h.ctx as { cwd: string }).cwd = f.root;
  const result = await h.graph.execute('four', { ...multiWriterPlan, limits: { maxAgents: 5 }, nodes: [...nodes, { ...verifiedPlan.nodes[1]!, dependsOn: nodes.map(n => n.id) }] }, undefined, undefined, h.ctx);
  assert.equal(result.details.state, 'completed', result.content[0].text); assert.equal(result.details.budget.launched, 5); assert.equal(checks, 5);
  assert.equal(f.git('status', '--porcelain'), ''); assert.equal((f.git('worktree', 'list', '--porcelain').match(/^worktree /gm) ?? []).length, 1);
});

test('dynamic refinement of a pending second writer retains first integration without replay or wrong workspace', async t => {
  const f = writerRepository(t); writeFileSync(join(f.root, 'other.txt'), 'old\n'); f.git('add', 'other.txt'); f.git('commit', '-qm', 'Second file');
  const second = { ...multiWriterPlan.nodes[1]!, dependsOn: ['planner'] }; let calls = 0;
  const h = harness(t, async options => {
    calls++;
    if (options.task.startsWith('DAG REVISION')) {
      assert.equal(readFileSync(join(options.cwd, 'file.txt'), 'utf8'), 'new');
      return { ...completed, text: JSON.stringify({ addNodes: [], replaceNodes: [{ ...second, task: 'Refined second writer', reasoning: { level: 'low', reason: 'Small scoped update.' } }] }) };
    }
    if (!options.task.startsWith('WRITER')) return { ...completed, text: reviewFrom(options.task) };
    if (options.task.includes('["other.txt"]')) { assert.match(options.task, /Refined second writer/); assert.equal(readFileSync(join(options.cwd, 'file.txt'), 'utf8'), 'old\n'); }
    return { ...completed, text: JSON.stringify({ changes: [{ path: options.task.includes('["other.txt"]') ? 'other.txt' : 'file.txt', content: 'new' }] }) };
  });
  fakeChecks(t, true, false, async function(this: CheckRunner, _input, hash) { return this.checks.map(check => ({ id: check.id, imageId: check.imageId, argv: check.argv, status: 'passed', exitCode: 0, cleanup: true, snapshotHash: hash, output: Buffer.from('pass'), durationMs: 1, container: 'fake' })); });
  (h.ctx as { cwd: string }).cwd = f.root;
  const result = await h.graph.execute('dynamic-multi', { ...multiWriterPlan, limits: { maxAgents: 5 }, maxRevisions: 1, nodes: [multiWriterPlan.nodes[0]!, { id: 'planner', title: 'Planner', task: 'Refine pending second writer', expectedResult: 'JSON', mode: 'plan', dependsOn: ['write'] }, second, multiWriterPlan.nodes[2]!] }, undefined, undefined, h.ctx);
  assert.equal(result.details.state, 'completed'); assert.equal(result.details.planVersion, 2); assert.equal(calls, 4); assert.equal(result.details.budget.launched, 4);
  assert.equal(f.git('status', '--porcelain'), '');
});

for (const cause of ['source', 'aggregate', 'cancel'] as const) {
  test(`multi-writer ${cause} during integration never publishes a partial or stale patch`, async t => {
    const f = writerRepository(t); writeFileSync(join(f.root, 'other.txt'), 'old\n'); f.git('add', 'other.txt'); f.git('commit', '-qm', 'Second file');
    const controller = new AbortController(); let calls = 0;
    const h = harness(t, async options => {
      calls++; return { ...completed, text: JSON.stringify({ changes: [{ path: options.task.includes('["other.txt"]') ? 'other.txt' : 'file.txt', content: 'new' }] }) };
    });
    fakeChecks(t, true, false, async function(this: CheckRunner, _input, hash) { return this.checks.map(check => ({ id: check.id, imageId: check.imageId, argv: check.argv, status: 'passed', exitCode: 0, cleanup: true, snapshotHash: hash, output: Buffer.from('pass'), durationMs: 1, container: 'fake' })); });
    let steps = 0; const integrate = WriteWorkspace.prototype.integrate;
    t.mock.method(WriteWorkspace.prototype, 'integrate', async function(this: WriteWorkspace, ...args: Parameters<typeof integrate>) {
      steps++;
      if (cause === 'source' && steps === 1) writeFileSync(join(args[0].root, 'file.txt'), 'changed after individual checks');
      if (cause === 'aggregate' && steps === 2) writeFileSync(join(this.root, 'file.txt'), 'changed between integration steps');
      if (cause === 'cancel') controller.abort(new Error('Cancel integration'));
      return integrate.apply(this, args);
    });
    (h.ctx as { cwd: string }).cwd = f.root;
    const result = await h.graph.execute('multi-negative', multiWriterPlan, controller.signal, undefined, h.ctx);
    assert.equal(result.details.state, cause === 'cancel' ? 'cancelled' : 'failed'); assert.equal(result.details.patch.path, undefined);
    assert.equal(calls, cause === 'cancel' ? 1 : 2); assert.equal(f.git('status', '--porcelain'), '');
    assert.equal((f.git('worktree', 'list', '--porcelain').match(/^worktree /gm) ?? []).length, 1);
  });
}

test('multi-writer cleanup attempts every owned worktree even if one fails; saved change is not successful', async t => {
  const f = writerRepository(t); writeFileSync(join(f.root, 'other.txt'), 'old\n'); f.git('add', 'other.txt'); f.git('commit', '-qm', 'Second file');
  const h = harness(t, async options => ({ ...completed, text: JSON.stringify({ changes: [{ path: options.task.includes('["other.txt"]') ? 'other.txt' : 'file.txt', content: 'new' }] }) }));
  (h.ctx as { cwd: string }).cwd = f.root; let confirmations = 0; h.setConfirm(() => ++confirmations === 1);
  const dispose = WriteWorkspace.prototype.dispose; let failed: WriteWorkspace | undefined; let disposals = 0;
  t.mock.method(WriteWorkspace.prototype, 'dispose', async function(this: WriteWorkspace) { disposals++; if (disposals === 1) { failed = this; throw new Error('isolated writer cleanup failed'); } return dispose.call(this); });
  try {
    await assert.rejects(() => h.graph.execute('cleanup-multi', { ...multiWriterPlan, checks: undefined, nodes: multiWriterPlan.nodes.slice(0, 2) }, undefined, undefined, h.ctx), /cleanup failed/);
    assert.equal(disposals, 3); assert.equal(f.git('status', '--porcelain'), '');
    const manifest = JSON.parse(readFileSync(join(h.evidence[0]!, 'manifest.json'), 'utf8')); assert.equal(manifest.report.state, 'failed');
  } finally { if (failed) await dispose.call(failed); }
});

for (const compatible of [true, false]) {
  test(`real Docker: writers pass separately; combined compatibility=${compatible}`, { skip: process.env.PI_WORKFLOWS_DOCKER_TESTS !== '1' }, async t => {
    const f = writerRepository(t); writeFileSync(join(f.root, 'other.txt'), 'old\n'); f.git('add', 'other.txt'); f.git('commit', '-qm', 'Second file');
    let reviews = 0;
    const h = harness(t, async options => {
      if (!options.task.startsWith('WRITER')) { reviews++; return { ...completed, text: reviewFrom(options.task) }; }
      return { ...completed, text: JSON.stringify({ changes: [{ path: options.task.includes('["other.txt"]') ? 'other.txt' : 'file.txt', content: 'new' }] }) };
    });
    (h.ctx as { cwd: string }).cwd = f.root;
    const script = '(test "$(cat file.txt)" = new || test "$(cat other.txt)" = new)' + (compatible ? '' : ' && test "$(cat file.txt)$(cat other.txt)" != newnew');
    const result = await h.graph.execute('multi-docker', { ...multiWriterPlan, checks: [{ id: 'compatibility', image: 'alpine:latest', argv: ['/bin/sh', '-c', script] }] }, undefined, undefined, h.ctx);
    assert.equal(result.details.state, compatible ? 'completed' : 'failed', result.content[0].text); assert.equal(reviews, compatible ? 1 : 0);
    assert.ok(result.details.evidence, result.content[0].text);
    const manifest = JSON.parse(readFileSync(result.details.evidence.manifestPath, 'utf8'));
    const statuses = ['writer-1-checks', 'writer-2-checks', 'checks'].map(id => JSON.parse(readFileSync(manifest.artifacts.find((a: any) => a.id === id).path, 'utf8')).results[0].status);
    assert.deepEqual(statuses, ['passed', 'passed', compatible ? 'passed' : 'failed']);
    if (!compatible) assert.equal(result.details.patch.path, undefined);
    assert.equal(f.git('status', '--porcelain'), ''); assert.equal((f.git('worktree', 'list', '--porcelain').match(/^worktree /gm) ?? []).length, 1);
  });
}

test('auto defaults OFF, needs human TUI opt-in, leaves effort unchanged and resets on session/project/reload', async t => {
  let calls = 0; const h = harness(t, async () => { calls++; return completed; });
  await assert.rejects(() => h.autoTool.execute('auto', { task:'Read file.' }, undefined, undefined, h.ctx), /OFF/);
  h.setConfirm(() => false); await h.command('auto on');
  await assert.rejects(() => h.autoTool.execute('auto', { task:'Read file.' }, undefined, undefined, h.ctx), /OFF/);
  h.setConfirm(() => true); await h.command('auto on');
  const policy = await h.events.before_agent_start!({},h.ctx); assert.match(policy.message.content,/auto ON/);
  const result = await h.autoTool.execute('auto', { task:'Read file.', defaultEffort:'low' }, undefined, undefined, h.ctx);
  assert.equal(calls,1); assert.equal(result.details.routing.selected,'single'); assert.equal(result.details.routing.risk,'read-only'); assert.equal(result.usage.totalTokens,17);
  await h.events.session_start!({},h.ctx); await assert.rejects(() => h.autoTool.execute('auto', { task:'Read file.' }, undefined, undefined, h.ctx), /OFF/);
  await h.command('auto on'); h.switchSession('another'); await h.command('auto status'); assert.match(h.notifications.at(-1)!,/OFF/);
});

test('auto cannot be enabled headlessly and project switch revokes session-local opt-in',async t=>{
  const h=harness(t);(h.ctx as {mode:string}).mode='rpc';await assert.rejects(()=>h.command('auto on'),/owner Pi TUI/);
  (h.ctx as {mode:string}).mode='tui';await h.command('auto on');(h.ctx as {cwd:string}).cwd='/another/project';
  await assert.rejects(()=>h.autoTool.execute('auto',{task:'Read.'},undefined,undefined,h.ctx),/OFF/);
  assert.equal(h.dialogs.filter(d=>d==='confirm').length,1);
});

test('auto multi-area uses ordinary exact approval and one usage delivery; no extra planner, scheduler or silent retry', async t => {
  let calls = 0; const h = harness(t, async () => { calls++; return completed; }); await h.command('auto on');
  const result = await h.autoTool.execute('auto',{task:'Compare two areas.',areas:['src/a','src/b'],defaultEffort:'low',limits:{maxAgents:3,maxTokens:5000},benchmarkCase:'two-areas'},undefined,undefined,h.ctx);
  assert.equal(calls,3);assert.equal(result.details.budget.launched,3);assert.equal(result.usage.totalTokens,51);assert.equal(result.details.routing.selected,'workflow');
  const manifest = JSON.parse(readFileSync(result.details.evidence.manifestPath,'utf8')); assert.equal(manifest.report.routing.source,'auto');assert.ok(manifest.report.finishedAt>=manifest.report.executionStartedAt);
  const identity = JSON.parse(readFileSync(join(result.details.evidence.directory,'identity.json'),'utf8'));assert.equal(identity.configuration.plan.benchmark.caseId,'two-areas');
  assert.deepEqual(h.dialogs,['confirm','select','select','select','confirm']);
});

test('auto accepts its proposed route without editor; declining or unsupported effort never launches', async t => {
  let calls = 0; const h = harness(t, async () => { calls++; return completed; }); await h.command('auto on');
  h.setEditor(() => assert.fail('No DAG editor is offered.'));
  const r=await h.autoTool.execute('edited',{task:'Read areas.',areas:['a','b']},undefined,undefined,h.ctx);
  assert.equal(r.details.routing.proposed,'workflow');assert.equal(r.details.routing.selected,'workflow');assert.equal(calls,3);
  h.setConfirm(()=>false);await h.autoTool.execute('decline',{task:'Read.'},undefined,undefined,h.ctx);assert.equal(calls,3);
  h.setConfirm(()=>true);h.setModels([{provider:'test',id:'selected-model',reasoning:false}]);
  h.setSelect(options => options[0]!.startsWith('1. ') ? options[0] : 'high');
  await assert.rejects(()=>h.autoTool.execute('effort',{task:'Read.',defaultEffort:'high'},undefined,undefined,h.ctx),/Unsupported effort/);assert.equal(calls,3);
});

test('auto writer keeps exact scope, tests/review warning and separate patch approval',async t=>{
  const f=writerRepository(t);let calls=0;const h=harness(t,async()=>{calls++;return {...completed,text:'{"changes":[{"path":"file.txt","content":"new"}]}'};});
  (h.ctx as {cwd:string}).cwd=f.root;await h.command('auto on');let confirms=0;h.setConfirm(()=>++confirms===1);
  const result=await h.autoTool.execute('change',{task:'Update file.',plan:writerPlan},undefined,undefined,h.ctx);
  assert.equal(calls,1);assert.equal(confirms,2);assert.equal(result.details.patch.state,'declined');assert.equal(result.details.state,'cancelled');assert.equal(result.details.routing.risk,'scoped-write');assert.equal(readFileSync(join(f.root,'file.txt'),'utf8'),'old\n');
});

test('reuse stages a pinned verified plan in the human editor, with no execution or learned-memory writes',async t=>{
  const f=writerRepository(t);let calls=0;const h=harness(t,async options=>{calls++;return {...completed,text:options.task.startsWith('WRITER')?'{"changes":[{"path":"file.txt","content":"new"}]}':reviewFrom(options.task)};});
  fakeChecks(t);(h.ctx as {cwd:string}).cwd=f.root;
  const result=await h.graph.execute('verified-template',verifiedPlan,undefined,undefined,h.ctx);assert.equal(calls,2);
  await h.command(`reuse ${result.details.runId}`);assert.equal(calls,2);assert.match(h.editorText(),/NO hereda autorización/);assert.match(h.editorText(),/sha256:aaaa/);assert.doesNotMatch(h.editorText(),/approved.*true/);
});

test('assessment command requires editor and separate confirmation, and benchmarking never runs models',async t=>{
  const f=writerRepository(t);let calls=0;const h=harness(t,async()=>{calls++;return completed;});(h.ctx as {cwd:string}).cwd=f.root;
  const r=await h.graph.execute('bench',{title:'Measured read',nodes:[{id:'read',title:'Read',task:'Read file.txt.',expectedResult:'Text',dependsOn:[]}],benchmark:{caseId:'read-case',objective:'Read file.txt.'}},undefined,undefined,h.ctx);
  h.setEditor(()=>JSON.stringify({quality:4,humanCorrections:0,recovery:'not-tested',unauthorizedEffects:'not-inspected',notes:'Manual review.'}));
  h.setConfirm(()=>false);await h.command(`assess ${r.details.runId}`);assert.equal(calls,1);
  h.setConfirm(()=>true);await h.command(`assess ${r.details.runId}`);assert.equal(calls,1);
  await h.command('benchmark read-case');assert.equal(calls,1);
  await h.command(`assess ${r.details.runId}`);assert.match(h.notifications.at(-1)!,/EEXIST/);
});

test('three categories ask exactly one model/effort each and execute/recover distinct effective assignments',async t=>{
  const f=writerRepository(t);const calls:AgentOptions[]=[];const h=harness(t,async options=>{calls.push(options);options.onEvent?.({type:'configured',provider:options.provider,model:options.model,effort:options.effort!});return completed;});
  (h.ctx as {cwd:string}).cwd=f.root;
  h.setModels([{provider:'test',id:'selected-model',reasoning:true,cost:{input:1,output:2}},{provider:'test',id:'alternative',reasoning:true,cost:{input:2,output:3}}]);
  h.setSelect((options,title)=>title!.startsWith('Modelo')?(title!.includes('Alta')?options.find(x=>x.includes('/alternative')):options.find(x=>x.includes('/selected-model'))):title!.includes('Alta')?'medium':title!.includes('Media')?'low':'off');
  const input={title:'Explicit needs',nodes:[['a','low'],['b','medium'],['c','high']].map(([id,level])=>({id,title:id,task:'Read file.txt.',expectedResult:'Text.',dependsOn:[],reasoning:{level,reason:'Explicit task need.'}}))};
  const result=await h.graph.execute('profiles',input,undefined,undefined,h.ctx);assert.equal(result.details.state,'completed');assert.equal(h.selections.length,7);
  assert.deepEqual(calls.map(x=>[x.model,x.effort]).sort(),[['selected-model','off'],['selected-model','low'],['alternative','medium']].sort());
  assert.deepEqual(result.details.profiles.high,{provider:'test',model:'alternative',effort:'medium'});
  await saveProfilePreferences(h.historyRoot,f.root,{high:{provider:'test',model:'selected-model',effort:'high'}});
  const restored=await loadHistory(h.historyRoot,f.root,result.details.runId);assert.deepEqual(restored.warnings,[]);
  assert.deepEqual(restored.runs[0]!.map(r=>[r.model,r.effort,r.effectiveEffort]),[['selected-model','off','off'],['selected-model','low','low'],['alternative','medium','medium']]);
  assert.equal(calls.length,3);assert.equal(result.usage.totalTokens,51);
});

test('approved revision reclassifies a reader within mapped profiles and recovery preserves each attempt assignment',async t=>{
  const f=writerRepository(t);const calls:{task:string;model:string}[]=[];
  const original={id:'read',title:'Reader',task:'OLD',expectedResult:'Text',dependsOn:[],reasoning:{level:'low',reason:'Provisional bounded read.'}};
  const h=harness(t,async options=>{calls.push({task:options.task,model:options.model});options.onEvent?.({type:'configured',provider:options.provider,model:options.model,effort:options.effort!});
    if(options.task.startsWith('DAG REVISION'))return {...completed,text:JSON.stringify({addNodes:[],replaceNodes:[{...original,task:'NEW',reasoning:{level:'high',reason:'Discovery requires deeper analysis.'}}]})};return completed;
  });
  (h.ctx as {cwd:string}).cwd=f.root;h.setModels([{provider:'test',id:'selected-model',reasoning:true,cost:{input:1,output:2}},{provider:'test',id:'alternative',reasoning:true,cost:{input:1,output:2}}]);
  h.setSelect((options,title)=>title!.startsWith('Modelo')&&title!.includes('Alta')?options.find(x=>x.includes('/alternative')):options[0]);
  const input={title:'Reclassify reader',maxRevisions:1,limits:{maxAgents:6},concurrency:1,nodes:[original,{id:'complex',title:'Complex',task:'Discover',expectedResult:'Text',dependsOn:[],reasoning:{level:'high',reason:'Complex independent discovery.'}},{id:'planner',title:'Plan',task:'Propose correction.',expectedResult:'JSON',dependsOn:['complex'],mode:'plan',reasoning:{level:'low',reason:'One bounded revision.'}}]};
  const result=await h.graph.execute('reclassify',input,undefined,undefined,h.ctx);assert.equal(result.details.state,'completed');assert.equal(result.details.planVersion,2);assert.equal(calls.length,4);
  const saved=await loadHistory(h.historyRoot,f.root,result.details.runId);assert.deepEqual(saved.warnings,[]);
  const attempts=saved.runs[0]!.filter(r=>r.nodeId==='read');assert.deepEqual(attempts.map(r=>[r.attemptId,r.model,r.reasoning!.level]),[['read-v1','selected-model','low'],['read-v2','alternative','high']]);assert.equal(attempts[0]!.validity,'invalidated');
});

test('next workflow proposes remembered model/effort but asks again; final rejection leaves preference untouched',async t=>{
  const h=harness(t);h.setModels([{provider:'test',id:'selected-model',reasoning:true,cost:{input:1,output:2}},{provider:'test',id:'alternative',reasoning:true,cost:{input:1,output:2}}]);
  const input={title:'Remember medium',nodes:[{id:'read',title:'Read',task:'Read.',expectedResult:'Text',dependsOn:[],reasoning:{level:'medium',reason:'Relate inputs.'}}]};
  h.setSelect((options,title)=>title!.startsWith('Modelo')?options.find(x=>x.includes('/alternative')):'high');
  await h.graph.execute('first',input,undefined,undefined,h.ctx);assert.deepEqual(await profilePreference(h.historyRoot,h.ctx.cwd,'medium'),{provider:'test',model:'alternative',effort:'high'});
  const before=h.selections.length;h.setSelect(options=>options[0]);h.setConfirm(()=>false);
  const result=await h.graph.execute('next',input,undefined,undefined,h.ctx);assert.equal(result.details.state,'cancelled');
  assert.match(h.selections[before]!.options[0]!,/alternative.*preferencia del proyecto/);assert.equal(h.selections[before+1]!.options[0],'high');
  assert.equal((await profilePreference(h.historyRoot,h.ctx.cwd,'medium'))!.effort,'high');
});

test('unavailable remembered model or unsupported remembered effort warns and requires explicit compatible choice',async t=>{
  const h=harness(t);await saveProfilePreferences(h.historyRoot,h.ctx.cwd,{low:{provider:'test',model:'gone',effort:'high'}});
  h.setConfirm(()=>false);await h.graph.execute('missing',workflow,undefined,undefined,h.ctx);assert.match(await h.readNotices(),/no disponible/);assert.equal(h.selections.length,3);
  await saveProfilePreferences(h.historyRoot,h.ctx.cwd,{low:{provider:'test',model:'selected-model',effort:'high'}});
  h.setModels([{provider:'test',id:'selected-model',reasoning:false,cost:{input:0,output:0}}]);
  await h.graph.execute('unsupported',workflow,undefined,undefined,h.ctx);assert.match(await h.readNotices(),/ya no compatible/);assert.deepEqual(h.selections.filter(s=>s.title.startsWith('Effort')).at(-1)!.options,['off']);
  assert.equal((await profilePreference(h.historyRoot,h.ctx.cwd,'low'))!.effort,'high');
});

test('cancelled partial category selection does not persist assignments, and preference save failure cannot launch agents',async t=>{
  let calls=0;const h=harness(t,async()=>{calls++;return completed;});
  h.setSelect((options,title)=>title!.startsWith('Effort')?undefined:options[0]);
  await h.graph.execute('partial',workflow,undefined,undefined,h.ctx);assert.equal(await profilePreference(h.historyRoot,h.ctx.cwd,'low'),undefined);assert.equal(calls,0);
  h.setSelect(options=>options[0]);writeFileSync(join(h.historyRoot,'preferences'),'not a directory',{mode:0o600});
  await assert.rejects(()=>h.graph.execute('disk',workflow,undefined,undefined,h.ctx),/EEXIST|ENOTDIR/);assert.equal(calls,0);
});

test('Markdown is the only DAG review surface and its exact approved bytes are retained as evidence',async t=>{
  const f=writerRepository(t);const h=harness(t);(h.ctx as {cwd:string}).cwd=f.root;
  h.setEditor(()=>assert.fail('No JSON/DAG editor allowed.'));
  h.setConfirm(details=>{assert.match(details,/plan\.md/);assert.doesNotMatch(details,/PRIVATE_TASK|\"nodes\"|ASIGNACIÓN POR CATEGORÍA/);return true;});
  const input={title:'Documented only',nodes:[{id:'read',title:'Title',task:'PRIVATE_TASK',expectedResult:'Text',dependsOn:[]}]};
  const result=await h.graph.execute('markdown',input,undefined,undefined,h.ctx);
  const bytes=readFileSync(h.documentPath(),'utf8');assert.match(bytes,/PRIVATE_TASK/);assert.match(bytes,/Asignación efectiva/);assert.ok(!h.dialogs.includes('editor'));
  const manifest=JSON.parse(readFileSync(result.details.evidence.manifestPath,'utf8'));const artifact=manifest.artifacts.find((a:any)=>a.id==='approval-document');assert.equal(readFileSync(artifact.path,'utf8'),bytes);
  writeFileSync(h.documentPath(),'Changed after completion');const saved=await loadHistory(h.historyRoot,f.root,result.details.runId);assert.deepEqual(saved.warnings,[]);
});

test('Markdown tampering during final approval stops launch and preference writes',async t=>{
  let calls=0;const h=harness(t,async()=>{calls++;return completed;});
  h.setConfirm(()=>{writeFileSync(h.documentPath(),'tampered');return true;});
  await assert.rejects(()=>h.graph.execute('tamper-md',workflow,undefined,undefined,h.ctx),/Markdown changed/);assert.equal(calls,0);
  assert.equal(await profilePreference(h.historyRoot,h.ctx.cwd,'low'),undefined);
});

test('budget question follows profiles, defaults No and disables suggested token/cost stops without opening an editor',async t=>{
  let calls=0;const h=harness(t,async()=>{calls++;return completed;});h.setEditor(()=>assert.fail('No budget editor unless explicitly enabled.'));
  const result=await h.graph.execute('budget-off',{...workflow,limits:{maxTokens:1,maxReportedCostUSD:0.000001}},undefined,undefined,h.ctx);
  assert.equal(result.details.state,'completed');assert.equal(calls,3);assert.equal(result.details.budget.limits.spendingLimits,false);assert.equal(result.details.budget.observedTokens,51);
  assert.ok(h.selections.at(-1)!.title.includes('Activar límites'));assert.match(h.selections.at(-1)!.options[0]!,/^No/);assert.match(readFileSync(h.documentPath(),'utf8'),/PRESUPUESTO OPCIONAL DESACTIVADO/);
});

test('explicit budget Yes offers editable suggestions after profiles and enforces approved edits',async t=>{
  let calls=0;const h=harness(t,async()=>{calls++;return completed;});h.setBudget(options=>options[1]);
  h.setEditor(text=>{assert.ok(h.selections.at(-1)!.title.includes('Activar límites'));const limits=JSON.parse(text);assert.equal(limits.maxTokens,200000);assert.equal(limits.maxReportedCostUSD,0.3);return JSON.stringify({...limits,maxTokens:10});});
  const result=await h.graph.execute('budget-on',{...workflow,concurrency:1},undefined,undefined,h.ctx);
  assert.equal(result.details.state,'budget_exceeded');assert.equal(calls,1);assert.equal(result.details.budget.limits.spendingLimits,true);assert.equal(result.details.budget.limits.maxTokens,10);
  assert.deepEqual(h.dialogs,['select','select','select','editor','confirm']);assert.match(readFileSync(h.documentPath(),'utf8'),/PRESUPUESTO ACTIVADO/);
});

for(const stage of ['choice','editor'])test(`cancel optional budget ${stage} does not launch or save profile preferences`,async t=>{
  let calls=0;const h=harness(t,async()=>{calls++;return completed;});h.setBudget(options=>stage==='choice'?undefined:options[1]);h.setEditor(()=>undefined);
  const result=await h.graph.execute('cancel-budget',workflow,undefined,undefined,h.ctx);assert.equal(result.details.state,'cancelled');assert.equal(calls,0);assert.equal(await profilePreference(h.historyRoot,h.ctx.cwd,'low'),undefined);
});

test('invalid budget edits cannot launch or alter proposed DAG permissions',async t=>{
  let calls=0;const h=harness(t,async()=>{calls++;return completed;});h.setBudget(options=>options[1]);
  for(const value of [{maxTokens:-1},{maxAgents:1},{maxTokens:10,spendingLimits:false},{nodes:[]}]){h.setEditor(()=>JSON.stringify(value));await assert.rejects(()=>h.graph.execute('bad-budget',workflow,undefined,undefined,h.ctx));}
  assert.equal(calls,0);
});

for(const complete of [true,false])test(`large dependencies require complete delivery, not a prefix or claim: complete=${complete}`,async t=>{
  const text='x'.repeat(60000)+'TAIL_MUST_KEEP';let calls=0;
  const h=harness(t,async options=>{calls++;if(calls===1)return {...completed,text};assert.match(options.task,/MANDATORY COMPLETE READS/);assert.equal(options.requiredInputs!.length,1);return {...completed,text:'Consumer response'};},complete);
  const input={title:'Full dependency',concurrency:1,limits:{maxAgents:2,maxResultBytesPerNode:100000,maxResultBytesTotal:200000},nodes:[{id:'source',title:'Source',task:'Produce report',expectedResult:'Report',dependsOn:[]},{id:'consumer',title:'Consumer',task:'Use ALL source data.',expectedResult:'Answer',dependsOn:['source']}]};
  const result=await h.graph.execute('full-input',input,undefined,undefined,h.ctx);assert.equal(result.details.state,complete?'completed':'failed');assert.equal(calls,2);
  const manifest=JSON.parse(readFileSync(result.details.evidence.manifestPath,'utf8'));const consumer=manifest.report.nodes.find((n:any)=>n.nodeId==='consumer');assert.equal(consumer.inputComplete,complete);
  const inputs=JSON.parse(readFileSync(manifest.artifacts.find((a:any)=>a.ref===consumer.inputsRef).path,'utf8'));assert.equal(inputs.complete,complete);assert.equal(inputs.inputs[0].bytes,Buffer.byteLength(text));assert.equal(inputs.inputs[0].ref,manifest.artifacts.find((a:any)=>a.id==='node-source-result').ref);
  const prompt=manifest.artifacts.find((a:any)=>a.ref===inputs.taskMessageRef);assert.equal(prompt.sha256,inputs.taskMessageSha256);assert.match(readFileSync(prompt.path,'utf8'),/^Delegated exploration task/);
});

test('a passing review JSON without delivery of a long required check log cannot verify or publish',async t=>{
  const f=writerRepository(t);let reviews=0;const h=harness(t,async options=>{if(options.task.startsWith('WRITER'))return {...completed,text:'{"changes":[{"path":"file.txt","content":"new"}]}'};reviews++;return {...completed,text:reviewFrom(options.task)};},false);
  fakeChecks(t,true,false,async function(this:CheckRunner,_input,hash){return this.checks.map(check=>({id:check.id,imageId:check.imageId,argv:check.argv,status:'passed',exitCode:0,cleanup:true,snapshotHash:hash,output:Buffer.from('x'.repeat(60000)+'LOG_TAIL_REQUIRED'),durationMs:1,container:'fake'}));});
  (h.ctx as {cwd:string}).cwd=f.root;const result=await h.graph.execute('review-input',verifiedPlan,undefined,undefined,h.ctx);assert.equal(result.details.state,'failed');assert.notEqual(result.details.verification.status,'passed');assert.equal(result.details.patch.path,undefined);assert.equal(reviews,1);
  const manifest=JSON.parse(readFileSync(result.details.evidence.manifestPath,'utf8'));const node=manifest.report.nodes.find((n:any)=>n.nodeId==='review');assert.equal(node.inputComplete,false);assert.match(node.error,/input delivery incomplete/);
});

test('missing model and already-aborted signal fail before any delegation', async t => {
  const h = harness(t);
  (h.ctx as { model?: unknown }).model = undefined;
  await assert.rejects(() => h.tool.execute('test', { task: 'Explore.' }, undefined, undefined, h.ctx), /Select a model/);
  const controller = new AbortController(); controller.abort(new Error('Already cancelled.'));
  await assert.rejects(() => h.tool.execute('test', { task: 'Explore.' }, controller.signal, undefined, h.ctx), /Already cancelled/);
  assert.equal(h.widgetText(), '');
});
