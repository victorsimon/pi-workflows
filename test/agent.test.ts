import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAgent, type AgentEvent, type AgentOptions } from '../src/agent.ts';

const cliPath = fileURLToPath(new URL('./fixtures/pi-rpc.mjs', import.meta.url));
function options(t: { after: (fn: () => void) => void }, extra: Partial<AgentOptions> = {}): AgentOptions {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-workflows-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return { task: 'case:success', cwd, provider: 'test', model: 'test-model', cliPath, timeoutMs: 5_000, ...extra };
}
function assertExited(pid: number) {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

test('uses restricted CLI options, waits for settled, and returns authoritative Unicode text and usage', async t => {
  let pid = 0;
  const result = await runAgent(options(t, { onProgress: tool => { pid = Number(tool.slice(4)); } }));
  assert.equal(result.text, 'Delegated result: café\u2028línea\u2029fin');
  assert.deepEqual(result.tokens, { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, total: 17 });
  assert.equal(result.cost, 0.001);
  assert.ok(pid > 0);
  assertExited(pid);
});

test('completion before prompt acknowledgement is not lost', async t => {
  const result = await runAgent(options(t, { task: 'case:fast' }));
  assert.equal(result.text, 'Fast result');
});

for (const [mode, error] of [
  ['provider-error', /provider unavailable/],
  ['length', /length/],
  ['empty', /no final text/],
  ['missing', /no final response/],
  ['aborted', /aborted/],
  ['handled', /did not start/],
  ['exit', /child crashed/],
  ['stats-exit', /exited before completion/],
  ['malformed', /JSON|Unexpected token/],
  ['invalid', /Invalid RPC record/],
  ['oversize', /exceeds 4 MiB/],
] as const) {
  test(`${mode} is an error, never a successful delegation`, async t => {
    let pid = 0;
    await assert.rejects(() => runAgent(options(t, { task: `case:${mode}`, onProgress: tool => { pid = Number(tool.slice(4)); } })), error);
    assert.ok(pid > 0);
    assertExited(pid);
  });
}

for (const [model, error] of [['startup-exit', /startup failed/], ['config-error', /configuration rejected/], ['bad-stats', /Invalid agent usage/]] as const) {
  test(`reports ${model}`, async t => {
    await assert.rejects(() => runAgent(options(t, { model })), error);
  });
}

test('deadline stops the child even when it never settles', async t => {
  let pid = 0;
  await assert.rejects(() => runAgent(options(t, { task: 'case:hang', timeoutMs: 500, onProgress: tool => { pid = Number(tool.slice(4)); } })), /deadline exceeded/);
  assert.ok(pid > 0);
  assertExited(pid);
});

for (const mode of ['hang', 'ignore-abort']) {
  test(`cancellation stops a ${mode} child before returning`, async t => {
    const controller = new AbortController();
    let pid = 0;
    await assert.rejects(() => runAgent(options(t, {
      task: `case:${mode}`, signal: controller.signal,
      onProgress(tool) { pid = Number(tool.slice(4)); controller.abort(new Error('Cancelled by user.')); },
    })), /Cancelled by user/);
    assert.ok(pid > 0);
    assertExited(pid);
  });
}

test('already-aborted signals fail before starting a process', async t => {
  const controller = new AbortController();
  controller.abort(new Error('Already cancelled.'));
  await assert.rejects(() => runAgent(options(t, { signal: controller.signal, cliPath: '/does/not/exist' })), /Already cancelled/);
});

test('emits provisional usage before final stats and cleanup without adding the same turn twice', async t => {
  const events: AgentEvent[] = [];
  await runAgent(options(t, { onEvent: event => events.push(event) }));
  const usage = events.filter(event => event.type === 'usage').map(event => event.usage);
  assert.ok(usage.some(snapshot => !snapshot.final && snapshot.tokens.total === 15));
  assert.equal(usage.at(-1)?.tokens.total, 17);
  assert.equal(usage.at(-1)?.final, true);
  assert.equal(usage.filter(snapshot => snapshot.final).length, 1);
  assert.equal(events.at(-1)?.type, 'cleanup');
  assert.deepEqual(events.at(-1), { type: 'cleanup', outcome: 'completed', error: undefined });
});

for (const cause of ['cancelled', 'timed_out'] as const) {
  test(`${cause} preserves partial usage before the process closes`, async t => {
    const controller = new AbortController();
    const events: AgentEvent[] = [];
    let pid = 0;
    await assert.rejects(() => runAgent(options(t, {
      task: 'case:usage-hang', timeoutMs: cause === 'timed_out' ? 500 : 5_000, signal: controller.signal,
      onProgress: tool => { pid = Number(tool.slice(4)); },
      onEvent(event) {
        events.push(event);
        if (cause === 'cancelled' && event.type === 'usage') controller.abort(new Error('User cancelled.'));
      },
    })), cause === 'cancelled' ? /User cancelled/ : /deadline/);
    assert.ok(events.some(event => event.type === 'usage' && !event.usage.final && event.usage.tokens.total === 10));
    assert.ok(events.some(event => event.type === 'cleanup' && event.outcome === cause));
    assert.ok(!events.some(event => event.type === 'usage' && event.usage.final));
    assertExited(pid);
  });
}

test('broken UI observers cannot change success or prevent child cleanup', async t => {
  let pid = 0;
  const result = await runAgent(options(t, {
    onProgress: tool => { pid = Number(tool.slice(4)); },
    onEvent() { throw new Error('UI unavailable.'); },
  }));
  assert.equal(result.text, 'Delegated result: café\u2028línea\u2029fin');
  assertExited(pid);
});

test('requested effort is passed to Pi and checked before the task starts', async t => {
  const events: AgentEvent[] = [];
  await runAgent(options(t, { effort: 'high', onEvent: event => events.push(event) }));
  const configured = events.findIndex(event => event.type === 'configured');
  const started = events.findIndex(event => event.type === 'started');
  assert.ok(configured >= 0 && configured < started);
  assert.deepEqual(events[configured], { type: 'configured', provider: 'test', model: 'test-model', effort: 'high' });
});

for (const model of ['clamped-thinking', 'wrong-model']) {
  test(`rejects ${model} without sending a task or choosing a fallback`, async t => {
    const events: AgentEvent[] = [];
    let tools = 0;
    await assert.rejects(() => runAgent(options(t, { model, effort: 'high', onProgress: () => { tools++; }, onEvent: event => events.push(event) })), /differs from the approved model\/effort/);
    assert.equal(tools, 0);
    assert.ok(!events.some(event => event.type === 'started'));
  });
}

test('validates task, model, directory and deadline before delegation', async t => {
  const base = options(t);
  for (const task of ['', '   ', 'x'.repeat(16_001)]) await assert.rejects(() => runAgent({ ...base, task }), /Task must/);
  for (const model of ['', '--help', 'bad\nmodel']) await assert.rejects(() => runAgent({ ...base, model }), /explicit provider and model/);
  for (const timeoutMs of [0, NaN, 600_001]) await assert.rejects(() => runAgent({ ...base, timeoutMs }), /Deadline/);
  await assert.rejects(() => runAgent({ ...base, cwd: cliPath }), /directory/);
});
