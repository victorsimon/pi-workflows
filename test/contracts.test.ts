import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseOutput, parseReview } from '../src/contracts.ts';
import { parsePlan, dependencyTask } from '../src/plan.ts';
import { executeDag } from '../src/dag.ts';

const contract = { fields: [{ name: 'paths', type: 'strings' as const }, { name: 'ok', type: 'boolean' as const }] };

test('bounded JSON contracts reject missing/extra/wrong fields and markdown instead of silently coercing', () => {
  assert.deepEqual(parseOutput('{"paths":["a.ts"],"ok":true}', contract), { paths: ['a.ts'], ok: true });
  for (const text of ['not json', '```json\n{}\n```', '{}', '{"paths":"a.ts","ok":true}', '{"paths":[],"ok":true,"extra":1}', '{"paths":[],"ok":"true"}']) assert.throws(() => parseOutput(text, contract));
});

test('review verdicts must reference exact host evidence and cannot invent references', () => {
  const text = (evidenceRefs: string[]) => JSON.stringify({ verdict: 'pass', evidenceRefs, findings: [] });
  assert.equal(parseReview(text(['snapshot@abc', 'checks@def']), ['snapshot@abc'], ['snapshot@abc', 'checks@def']).verdict, 'pass');
  assert.throws(() => parseReview(text(['checks@def']), ['snapshot@abc'], ['snapshot@abc', 'checks@def']), /exact host evidence/);
  assert.throws(() => parseReview(text(['snapshot@abc', 'invented@123']), ['snapshot@abc'], ['snapshot@abc']), /exact host evidence/);
  assert.throws(() => parseReview('{"verdict":true}', [], []), /Invalid/);
});

test('review supports the bounded evidence catalog including individual/combined logs and maximal refs',()=>{
  const refs=Array.from({length:128},(_,i)=>String(i).padEnd(64,'x')+'@'+'a'.repeat(64));
  assert.equal(parseReview(JSON.stringify({verdict:'pass',evidenceRefs:refs,findings:[]}),refs,refs).evidenceRefs.length,128);
});

test('invalid JSON blocks consumers before launch; typed context is not truncated into invalid JSON', async () => {
  const plan = parsePlan({ title: 'Contracts', provider: 'test', model: 'fake', defaultEffort: 'off', concurrency: 1, nodes: [
    { id: 'a', title: 'A', task: 'Explore', expectedResult: 'JSON', dependsOn: [], outputContract: contract },
    { id: 'b', title: 'B', task: 'Consume', expectedResult: 'Summary', dependsOn: ['a'] },
  ] });
  let calls = 0;
  const states = await executeDag(plan, async () => { calls++; return 'invalid JSON'; }, new AbortController().signal, () => {});
  assert.equal(states[0]?.state, 'failed');
  assert.equal(states[1]?.state, 'blocked');
  assert.equal(calls, 1);
  const typed = dependencyTask(plan.nodes[1]!, new Map([['a', '{"paths":["a.ts"],"ok":true}']]), new Map([['a', contract]]));
  assert.match(typed, /validated-json/);
  assert.throws(() => dependencyTask(plan.nodes[1]!, new Map([['a', JSON.stringify({ paths: ['x'.repeat(10_000)], ok: true })]]), new Map([['a', contract]])), /not be silently truncated/);
});
