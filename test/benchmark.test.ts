import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from '../src/history.ts';
import { EvidenceStore, digest } from '../src/evidence.ts';
import type { Verification } from '../src/contracts.ts';
import { parsePlan, type WorkflowNode } from '../src/plan.ts';
import { benchmarkReport, assessRun, emptyAssessment, parseAssessment, reusablePlan, savedRun } from '../src/benchmark.ts';

async function fixture(t:TestContext) {
  const dir=await fs.mkdtemp(join(tmpdir(),'pi-benchmark-')), cwd=join(dir,'repo'), root=join(dir,'history'); await fs.mkdir(cwd);
  const env={...Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('GIT_'))),GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'};
  const git=(...args:string[])=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false','-c','user.name=Test','-c','user.email=test@example.invalid','-C',cwd,...args],{env});
  git('-c','init.templateDir=','init','-q'); await fs.writeFile(join(cwd,'file.txt'),'old\n');git('add','.');git('commit','-qm','base');
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const make=async (count=1, effort='low', verified=false, tag=true, profileModel?: string) => {
    const nodes:WorkflowNode[]=Array.from({length:count},(_,i)=>({id:`n${i}`,title:`Node ${i}`,task:'Read file.txt.',expectedResult:'Text',dependsOn:[],...(profileModel?{reasoning:{level:'low' as const,reason:'Read a bounded fixture.'}}:{}),...(verified?{mode:'write',writePaths:['file.txt']}: {})}));
    const plan=parsePlan({title:'Measured task',provider:'test',model:'same-model',defaultEffort:effort,concurrency:1,limits:{maxAgents:4,maxTokens:20000},nodes,...(profileModel?{profiles:{low:{provider:'test',model:profileModel,effort:'low'}}}:{}),...(tag?{benchmark:{caseId:'case-a',objective:'Find contents of file.txt.'}}:{}),...(verified?{checks:[{id:'test',image:'alpine:latest',argv:['true']}]}:{})});
    const history=await RunHistory.start(root,cwd,'owner',{plan,...(verified?{pinnedChecks:[{id:'test',imageId:'sha256:'+'a'.repeat(64)}]}:{})});
    const store=await EvidenceStore.create(plan.limits!.maxResultBytesTotal!,history.directory);
    const records=[];
    for (const n of nodes) {const a=await store.save(`node-${n.id}-result`,'result','result','txt',n.id);records.push({nodeId:n.id,status:'completed',contractValidated:true,startedAt:1000,finishedAt:1500,resultRef:a.ref,usage:{tokens:{input:10,output:5,cacheRead:2,cacheWrite:0,total:17},cost:0.001,final:true}});}
    history.event('host',{type:'test-host-completion'});
    const verification:Verification={status:verified?'passed':'not_requested',reason:'Synthetic trusted-host fixture, no real checks/model.',scope:'Test fixture only.'};
    const report={state:'completed',executionState:'completed',executionStartedAt:1000,executionFinishedAt:1500,finishedAt:1800,verification,nodes:records,budget:{limits:plan.limits,launched:count,retainedBytes:6*count,observedTokens:17*count,reportedCost:0.001*count,usageComplete:true}};
    await history.commit(await store.finish(report)); return {id:history.identity.id,directory:history.directory,plan};
  };
  return {root,cwd,make};
}

test('paired benchmarks compare declared identical inputs without inventing human scores or a winner',async t=>{
  const f=await fixture(t); const one=await f.make(1),many=await f.make(2);
  const r=await benchmarkReport(f.root,f.cwd,'case-a');assert.equal(r.pair.comparable,true);assert.equal(r.pair.single,one.id);assert.equal(r.pair.workflow,many.id);
  assert.deepEqual(r.rows.map(x=>x.tokens),[17,34]);assert.ok(r.rows.every(x=>x.executionMs===500&&x.wallMs===800&&x.assessment===null));assert.match(r.interpretation,/No automatic winner/);assert.match(r.measurementScope,/excludes parent-model/);
});
test('comparison uses category model assignments, not unused legacy top-level model fields',async t=>{
  const f=await fixture(t);await f.make(1,'low',false,true,'profile-a');await f.make(2,'low',false,true,'profile-b');
  const different=await benchmarkReport(f.root,f.cwd,'case-a');assert.equal(different.pair.comparable,false);assert.equal(different.rows[0]!.assignments[0]!.model,'profile-a');assert.equal(different.rows[1]!.assignments[0]!.model,'profile-b');
  await f.make(2,'low',false,true,'profile-a');assert.equal((await benchmarkReport(f.root,f.cwd,'case-a')).pair.comparable,true);
});

test('human assessment is immutable and bound to exact manifest; unknown is not reported as zero',async t=>{
  const f=await fixture(t);const run=await f.make();
  await assessRun(f.root,f.cwd,run.id,{...emptyAssessment,quality:4,humanCorrections:2,recovery:'not-tested',notes:'Reviewed the result.'},'human-session');
  await assert.rejects(()=>assessRun(f.root,f.cwd,run.id,emptyAssessment,'other-session'),/EEXIST/);
  const r=await benchmarkReport(f.root,f.cwd,'case-a');assert.equal(r.rows[0]!.assessment!.quality,4);assert.equal(r.rows[0]!.assessment!.humanCorrections,2);assert.equal(r.rows[0]!.assessment!.recovery,'not-tested');
  const path=join(f.root,'assessments',digest(await fs.realpath(f.cwd)),run.id+'.json');const saved=JSON.parse(await fs.readFile(path,'utf8'));saved.manifestSha256='0'.repeat(64);await fs.writeFile(path,JSON.stringify(saved));
  await assert.rejects(()=>benchmarkReport(f.root,f.cwd,'case-a'),/not bound/);
});
test('different effort, changed snapshot, missing pair, missing quality and malformed assessments do not imply measured superiority',async t=>{
  const f=await fixture(t);await f.make(1);assert.equal((await benchmarkReport(f.root,f.cwd,'case-a')).pair.comparable,false);
  await f.make(2,'high');assert.equal((await benchmarkReport(f.root,f.cwd,'case-a')).pair.comparable,false);
  await fs.writeFile(join(f.cwd,'file.txt'),'changed');assert.ok((await benchmarkReport(f.root,f.cwd,'case-a')).rows.every(x=>x.comparisonKey===null));
  for(const v of [{...emptyAssessment,quality:0},{...emptyAssessment,quality:6},{...emptyAssessment,humanCorrections:-1},{...emptyAssessment,notes:'\x1b[2J'},{...emptyAssessment,passed:true}])assert.throws(()=>parseAssessment(v));
});
test('corrupt/incomplete evidence and untagged human ratings fail closed',async t=>{
  const f=await fixture(t);const run=await f.make(1,'low',false,false);
  await assert.rejects(()=>assessRun(f.root,f.cwd,run.id,emptyAssessment,'human'),/explicitly tagged/);
  await fs.appendFile(join(run.directory,'manifest.json'),'changed');await assert.rejects(()=>savedRun(f.root,f.cwd,run.id),/not valid/);
  await assert.rejects(()=>savedRun(f.root,f.cwd,'../escape'),/Invalid run/);
});
test('failed and incomplete telemetry remain visible; unsealed runs are not counted as completed pairs',async t=>{
  const f=await fixture(t);await f.make(1);const failed=await f.make(2);
  const manifestPath=join(failed.directory,'manifest.json'),sealPath=join(failed.directory,'commit.json');
  const m=JSON.parse(await fs.readFile(manifestPath,'utf8'));m.report.state='failed';delete m.report.budget.reportedCost;m.report.budget.usageComplete=false;
  const bytes=JSON.stringify(m);await fs.writeFile(manifestPath,bytes);const seal=JSON.parse(await fs.readFile(sealPath,'utf8'));seal.manifestSha256=digest(bytes);await fs.writeFile(sealPath,JSON.stringify(seal));
  const report=await benchmarkReport(f.root,f.cwd,'case-a');const row=report.rows.find(r=>r.runId===failed.id)!;
  assert.equal(row.state,'failed');assert.equal(row.usageComplete,false);assert.equal(row.reportedCostUSD,null);assert.equal(row.assessment,null);assert.match(report.interpretation,/No automatic winner/);
  const incomplete=await f.make(2);await fs.rm(join(incomplete.directory,'commit.json'));
  assert.equal((await benchmarkReport(f.root,f.cwd,'case-a')).rows.some(r=>r.runId===incomplete.id),false);
  await assert.rejects(()=>savedRun(f.root,f.cwd,incomplete.id),/ENOENT/);
});

test('reuse only returns a current verified plan with checks pinned; never approval, benchmark label, replay or provider routing',async t=>{
  const f=await fixture(t);const unverified=await f.make();await assert.rejects(()=>reusablePlan(f.root,f.cwd,unverified.id),/current confirmed passed/);
  const run=await f.make(1,'low',true);const input=await reusablePlan(f.root,f.cwd,run.id);
  assert.equal(input.benchmark,undefined);assert.equal(input.automation,undefined);assert.equal((input as any).approved,undefined);assert.equal((input as any).provider,undefined);assert.equal(input.checks![0]!.image,'sha256:'+'a'.repeat(64));
  await fs.writeFile(join(f.cwd,'file.txt'),'new local state');await assert.rejects(()=>reusablePlan(f.root,f.cwd,run.id),/current confirmed passed/);
});
