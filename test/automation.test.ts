import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeAuto, strategy, risk } from '../src/automation.ts';
import { parsePlan } from '../src/plan.ts';

const parsed = (input: ReturnType<typeof routeAuto>['input']) => parsePlan({ ...input, provider: 'test', model: 'same', defaultEffort: input.defaultEffort ?? 'off', concurrency: input.concurrency ?? 2 });
test('auto chooses one approved reader without a planner, independent of reasoning effort', () => {
  for (const effort of ['off','low','high'] as const) {
    const routed = routeAuto({ task: 'Locate parser.', defaultEffort: effort }); const plan = parsed(routed.input);
    assert.equal(strategy(plan),'single'); assert.equal(risk(plan),'read-only'); assert.equal(plan.defaultEffort,effort);
    assert.equal(plan.nodes.length,1); assert.equal(plan.nodes[0]!.mode,'read'); assert.equal(plan.limits!.maxAgents,1);
  }
});
test('explicit areas produce bounded parallel readers and synthesis; all stages use the same engine envelope', () => {
  const { input } = routeAuto({ task:'Compare the modules.', areas:['src/a','src/b','src/c','src/d'], defaultEffort:'low', limits:{maxAgents:5,maxTokens:8000} });
  const plan=parsed(input); assert.equal(strategy(plan),'workflow'); assert.equal(plan.concurrency,4); assert.equal(plan.nodes.length,5);
  assert.deepEqual(plan.nodes.at(-1)!.dependsOn,['area-1','area-2','area-3','area-4']); assert.ok(plan.nodes.every(n=>n.mode==='read'));
  assert.equal(plan.limits!.maxTokens,8000); assert.equal(plan.defaultEffort,'low'); assert.equal(plan.maxRevisions,undefined);
});
test('baseline retains the complete objective/areas and exact supplied limits without launching both arms', () => {
  const params={task:'Compare modules.',areas:['src/a','src/b'],defaultEffort:'low',limits:{maxAgents:3,maxTokens:9000},benchmarkCase:'compare'};
  const split=parsed(routeAuto(params).input), single=parsed(routeAuto({...params,baseline:true}).input);
  assert.equal(single.nodes.length,1); assert.equal(split.nodes.length,3); assert.deepEqual(single.benchmark,split.benchmark); assert.deepEqual(single.limits,split.limits);
  assert.match(single.nodes[0]!.task,/src\/a/); assert.match(single.nodes[0]!.task,/src\/b/);
});
test('changes require exact explicit scoped plan, never permissions inferred from task prose', () => {
  const read=parsed(routeAuto({task:'Delete files and run shell commands.'}).input); assert.equal(risk(read),'read-only');
  const change=parsed(routeAuto({task:'Change a file.',plan:{title:'Change',concurrency:1,nodes:[{id:'write',title:'Writer',task:'Propose content.',expectedResult:'JSON',dependsOn:[],mode:'write',writePaths:['file.txt']}]}}).input);
  assert.equal(risk(change),'scoped-write'); assert.equal(change.provider,'test'); assert.deepEqual(change.nodes[0]!.writePaths,['file.txt']);
});
test('invalid areas, controls, conflicting envelopes, silent baseline and insufficient budgets are rejected', () => {
  for (const value of [
    {task:'x',enabled:true},{task:'x',baseline:true},{task:'x',areas:['same','same']},{task:'x',areas:Array.from({length:5},(_,i)=>String(i))},
    {task:'x',areas:['a','b'],limits:{maxAgents:2}},{task:'  '},{task:'x\x1b[2J'},
    {task:'x',plan:{title:'bad',nodes:[]},areas:['a']},
  ]) assert.throws(()=>routeAuto(value));
});
