import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { JsonAgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { UsageTracker, totalUsage, type UsageSnapshot } from '../src/usage.ts';

const event = (value: unknown) => value as JsonAgentSessionEvent;
const raw = (output: number) => ({ input: 10, output, cacheRead: 2, cacheWrite: 0, totalTokens: 12 + output, cost: { total: output / 1_000 } });
const start = (timestamp: number) => event({ type: 'message_start', message: { role: 'assistant', timestamp } });
const update = (output: number) => event({ type: 'message_update', usage: raw(output) });
const end = (timestamp: number, output: number) => event({ type: 'message_end', message: { role: 'assistant', timestamp, usage: raw(output) } });

test('cumulative streaming snapshots replace previous values rather than adding each delta', () => {
  const tracker = new UsageTracker();
  tracker.observe(start(1));
  assert.equal(tracker.observe(update(1))?.tokens.total, 13);
  assert.equal(tracker.observe(update(2))?.tokens.total, 14);
  assert.equal(tracker.observe(update(2))?.tokens.total, 14);
  assert.equal(tracker.observe(end(1, 3))?.tokens.total, 15);
  tracker.observe(start(2));
  assert.equal(tracker.observe(update(1))?.tokens.total, 28);
});

test('duplicate ends, late starts and updates after an end cannot double count completed turns', () => {
  const tracker = new UsageTracker();
  tracker.observe(start(1));
  assert.equal(tracker.observe(end(1, 3))?.tokens.total, 15);
  assert.equal(tracker.observe(end(1, 3)), undefined);
  assert.equal(tracker.observe(start(1)), undefined);
  assert.equal(tracker.observe(update(99)), undefined);
  tracker.observe(start(2));
  assert.equal(tracker.observe(end(1, 99)), undefined);
  assert.equal(tracker.observe(update(1))?.tokens.total, 28);
});

test('an older message ending while another streams does not steal its usage slot', () => {
  const tracker = new UsageTracker();
  tracker.observe(start(2));
  assert.equal(tracker.observe(update(1))?.tokens.total, 13);
  assert.equal(tracker.observe(end(1, 2))?.tokens.total, 27);
  assert.equal(tracker.observe(update(3))?.tokens.total, 29);
});

test('unknown, zero-filled, negative and malformed usage is not presented as a free run', () => {
  const tracker = new UsageTracker();
  assert.equal(tracker.observe(update(1)), undefined);
  tracker.observe(start(1));
  for (const usage of [undefined, {}, { ...raw(1), input: -1 }, { ...raw(1), totalTokens: NaN }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }]) {
    assert.equal(tracker.observe(event({ type: 'message_update', usage })), undefined);
  }
  const result = tracker.observe(event({ type: 'message_update', usage: { ...raw(1), cost: undefined } }));
  assert.equal(result?.tokens.total, 13);
  assert.equal(result?.cost, undefined);
  assert.equal(result?.final, false);
});

test('totals count each run once, distinguish partial/unknown and preserve real reported zero', () => {
  const known: UsageSnapshot = { tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, total: 17 }, cost: 0.001, final: true };
  assert.equal(totalUsage([]), undefined);
  assert.equal(totalUsage([undefined]), undefined);
  assert.equal(totalUsage([known])?.tokens.total, 17);
  assert.equal(totalUsage([known])?.final, true);
  assert.equal(totalUsage([known, undefined])?.final, false);
  assert.equal(totalUsage([known, { ...known, final: false }])?.tokens.total, 34);
  assert.equal(totalUsage([known, { ...known, cost: undefined }])?.cost, undefined);
  assert.equal(totalUsage([{ ...known, cost: 0 }])?.cost, 0);
});
