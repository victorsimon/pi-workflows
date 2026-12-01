import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RunBudget, BudgetExceededError, resolveLimits, type LimitInput } from '../src/budget.ts';
import type { UsageSnapshot } from '../src/usage.ts';

const usage = (tokens: number, cost?: number, final = false): UsageSnapshot => ({ tokens: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, total: tokens }, cost, final });

test('limits reject malformed, infinite, negative and inconsistent budgets', () => {
  for (const input of [{ maxAgents: 0 }, { maxAgents: 17 }, { maxTokens: NaN }, { maxDurationSeconds: Infinity }, { maxReportedCostUSD: 0 }, { maxReportedCostUSD: NaN }, { maxResultBytesPerNode: 20, maxResultBytesTotal: 10 }, { approved: true }]) assert.throws(() => resolveLimits(input as LimitInput));
  assert.equal(resolveLimits().maxAgents, 16);
  assert.equal(resolveLimits().maxTokens, 200_000);
  assert.equal(resolveLimits({ maxTokens: undefined }).maxTokens, 200_000);
});

test('agent reservations are cumulative, unique and never refunded', t => {
  const failures: Error[] = [];
  const budget = new RunBudget(resolveLimits({ maxAgents: 2 }), error => failures.push(error));
  t.after(() => budget.dispose());
  budget.reserve('a'); budget.retain('a', 'result');
  assert.throws(() => budget.reserve('a'), /Duplicate/);
  budget.reserve('b');
  assert.throws(() => budget.reserve('c'), BudgetExceededError);
  assert.equal(budget.snapshot().launched, 2);
  assert.equal(failures.length, 1);
});

test('observed usage replaces snapshots, cannot refund tokens/cost, and keeps stop reason irreversible', t => {
  const failures: Error[] = [];
  const budget = new RunBudget(resolveLimits({ maxTokens: 20 }), error => failures.push(error));
  t.after(() => budget.dispose());
  budget.reserve('a'); budget.reserve('b');
  budget.observe('a', usage(10, 0.01)); budget.observe('a', usage(10, 0.01));
  budget.observe('a', usage(5, 0.005, true));
  assert.equal(budget.snapshot().observedTokens, 10);
  assert.equal(budget.snapshot().reportedCost, 0.01);
  budget.observe('b', usage(10, undefined));
  assert.equal(failures.length, 1);
  assert.match(budget.snapshot().reason!, /token budget/);
  budget.observe('b', usage(30, 0.1, true));
  assert.equal(budget.snapshot().observedTokens, 40);
  assert.throws(() => budget.reserve('c'), /token budget/);
});

test('missing cost/usage remains unknown; reported cost threshold is not an exact billing cap', t => {
  const budget = new RunBudget(resolveLimits({ maxReportedCostUSD: 0.02 }), () => {});
  t.after(() => budget.dispose());
  budget.reserve('a');
  assert.equal(budget.snapshot().reportedCost, undefined);
  assert.equal(budget.snapshot().usageComplete, false);
  budget.observe('a', usage(10));
  assert.equal(budget.snapshot().reportedCost, undefined);
  budget.observe('a', usage(15, 0.03, true));
  assert.match(budget.snapshot().reason!, /not a billing cap/);
});

test('result limits count UTF-8 bytes and prevent subsequent launches when exactly full', t => {
  const budget = new RunBudget(resolveLimits({ maxAgents: 3, maxResultBytesPerNode: 4, maxResultBytesTotal: 6 }), () => {});
  t.after(() => budget.dispose());
  budget.reserve('a'); budget.reserve('b');
  budget.retain('a', '😀'); budget.retain('b', 'é');
  assert.equal(budget.snapshot().retainedBytes, 6);
  assert.throws(() => budget.reserve('c'), /result budget is full/);
  assert.equal(budget.snapshot().launched, 2);
});

test('oversized results are rejected before retention and repeated retention cannot double count', t => {
  const budget = new RunBudget(resolveLimits({ maxResultBytesPerNode: 4, maxResultBytesTotal: 8 }), () => {});
  t.after(() => budget.dispose());
  budget.reserve('a'); budget.retain('a', 'ok');
  assert.throws(() => budget.retain('a', 'ok'), /Invalid result/);
  budget.reserve('b');
  assert.throws(() => budget.retain('b', '😀x'), /Per-node/);
  assert.equal(budget.snapshot().retainedBytes, 2);
});

test('explicit spending OFF disables only token/cost stops, not usage accounting or technical limits', t => {
  const failures:Error[]=[];const budget=new RunBudget(resolveLimits({spendingLimits:false,maxAgents:1,maxTokens:1,maxReportedCostUSD:0.001,maxResultBytesPerNode:3,maxResultBytesTotal:3}),error=>failures.push(error));t.after(()=>budget.dispose());
  budget.reserve('a');budget.observe('a',usage(100,1,true));budget.check();assert.equal(failures.length,0);assert.equal(budget.snapshot().observedTokens,100);assert.equal(budget.snapshot().reportedCost,1);assert.equal(budget.snapshot().usageComplete,true);
  assert.throws(()=>budget.retain('a','oversized'),/result byte/);assert.equal(failures.length,1);
});
test('explicit spending ON and legacy absent flag retain threshold enforcement',t=>{
  for(const spendingLimits of [undefined,true]){const budget=new RunBudget(resolveLimits({spendingLimits,maxTokens:1}),()=>{});t.after(()=>budget.dispose());budget.reserve('a');budget.observe('a',usage(2));assert.throws(()=>budget.check(),/token budget/);}
});

test('duration aborts once and disposed budgets leave no live deadline timer', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let aborted = 0;
  const budget = new RunBudget(resolveLimits({ maxDurationSeconds: 1 }), () => { aborted++; });
  t.after(() => budget.dispose());
  budget.reserve('a');
  t.mock.timers.tick(1_001);
  assert.equal(aborted, 1);
  assert.throws(() => budget.check(), /duration/);
  budget.dispose(); t.mock.timers.tick(10_000);
  assert.equal(aborted, 1);
});
