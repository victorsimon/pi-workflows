import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { BackgroundUI } from '../src/background-ui.ts';
import { readState, request, type Job } from '../src/supervisor.ts';
import { parsePlan } from '../src/plan.ts';
import { loadHistory } from '../src/history.ts';
import { saveProfilePreferences } from '../src/profile-preferences.ts';

test('background uses exact approved per-category models, ignores later preferences and recovers effective assignments',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'pi-bg-profiles-')),cwd=join(root,'project'),history=join(root,'history');await fs.mkdir(cwd);
  const worker=fileURLToPath(new URL('./fixtures/supervisor-worker.ts',import.meta.url));
  const ui=new BackgroundUI({appendEntry(){}} as unknown as ExtensionAPI,history,()=>{},worker);
  let owned: Job | undefined;
  t.after(async()=>{await ui.detach();if(owned){try{const state=await readState(owned);await request(owned,state.session,state.client,'cancel');}catch{}}await fs.rm(root,{recursive:true,force:true});});
  const ctx={cwd,mode:'tui',hasUI:true,sessionManager:{getSessionId:()=> 'owner',getEntries:()=>[]},ui:{notify(){},confirm:async()=>true}} as unknown as ExtensionContext;
  const plan=parsePlan({title:'Two approved profiles',provider:'test',model:'selected-model',defaultEffort:'off',concurrency:2,background:{onExit:'continue'},limits:{maxAgents:2,maxDurationSeconds:15,spendingLimits:false,maxTokens:1,maxReportedCostUSD:0.000001},profiles:{low:{provider:'test',model:'selected-model',effort:'off'},high:{provider:'test',model:'alternative',effort:'high'}},nodes:[
    {id:'a',title:'A',task:'case:success slow',expectedResult:'Text',dependsOn:[],reasoning:{level:'low',reason:'Bounded read.'}},
    {id:'b',title:'B',task:'case:success',expectedResult:'Text',dependsOn:['a'],reasoning:{level:'high',reason:'Relate difficult evidence.'}},
  ]});
  const job=await ui.start(ctx,plan,new AbortController().signal);owned=job;
  await saveProfilePreferences(history,cwd,{high:{provider:'test',model:'selected-model',effort:'off'}});
  let state=await readState(job);
  for(let n=0;n<160&&!['completed','failed','cancelled'].includes(state.stage);n++){await new Promise(r=>setTimeout(r,75));state=await readState(job);}
  assert.equal(state.stage,'completed',state.error ?? 'Background profiles did not complete.');assert.equal(state.result.details.budget.launched,2);assert.equal(state.result.details.budget.limits.spendingLimits,false);assert.ok(state.result.details.budget.observedTokens>1);
  assert.deepEqual(state.records.map(r=>[r.model,r.effort,r.effectiveEffort]),[['selected-model','off','off'],['alternative','high','high']]);
  const saved=await loadHistory(history,cwd,state.runId);assert.deepEqual(saved.warnings,[]);
  assert.deepEqual(saved.runs[0]!.map(r=>[r.model,r.effort,r.effectiveEffort]),[['selected-model','off','off'],['alternative','high','high']]);
});
