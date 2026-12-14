import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Campaign, campaignCommand } from '../src/campaign.ts';
import { RunHistory } from '../src/history.ts';
import { EvidenceStore, digest } from '../src/evidence.ts';
import { inspectRepository, campaignCommitEvidence, WriteWorkspace } from '../src/workspace.ts';
import { parsePlan } from '../src/plan.ts';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

async function fixture(t: TestContext, n = 1) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'pi-campaign-')), cwd = join(dir, 'repo'), root = join(dir, 'history');
  await fs.mkdir(cwd);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', ['-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false','-c','user.name=Test','-c','user.email=test@example.invalid','-C',cwd,...args], { env, stdio: ['pipe','pipe','pipe'] });
  git('-c','init.templateDir=','init','-q','-b','main');
  await fs.writeFile(join(cwd,'file.txt'),'old\n'); await fs.writeFile(join(cwd,'cleanup.txt'),'proposal\n');
  git('add','.'); git('commit','-qm','base'); const base = git('rev-parse','HEAD').toString().trim();
  const results = [{ id: 'tests', passed: true as const, result: 'All checks pass; complete.' }];
  const spec = { intent: 'Refine one grounded topic per iteration.', forgeRepository: 'owner/repo', targetBranch: 'main', allowedPaths: ['file.txt','cleanup.txt'], acceptancePaths: ['cleanup.txt'], requiredChecks: ['tests'], deadline: Date.now()+60_000 };
  let campaign = await Campaign.create(root,cwd,'human',n,spec);
  const advance = async (kind: Parameters<Campaign['prepare']>[0], value: unknown, runId?: string) => {
    campaign = await campaign.append(await campaign.prepare(kind,value,runId),'human'); return campaign;
  };
  const open = () => advance('open',{ topic:'One topic',purpose:'A substantive fixture change.',files:['file.txt'],entryChecks:results });
  const makeRun = async (overrides: { state?: string; verification?: 'passed' | 'failed' | 'unverified'; verdict?: 'pass' | 'fail'; patchState?: string; base?: string; mode?: 'read' | 'write' } = {}) => {
    git('switch','-c','candidate-'+Date.now()); await fs.writeFile(join(cwd,'file.txt'),'new\n'); git('add','.'); git('commit','-qm','candidate');
    const head = git('rev-parse','HEAD').toString().trim(), patch = git('diff','--binary','--no-color','--no-ext-diff','--no-textconv',base,head,'--'); git('switch','main');
    const repository = await inspectRepository(cwd);
    const workspace = await WriteWorkspace.create(repository);
    let snapshotHash: string;
    try {
      await workspace.apply(JSON.stringify({changes:[{path:'file.txt',content:'new\n'}]}),['file.txt']);
      snapshotHash = (await workspace.snapshot(['file.txt'])).hash;
      assert.equal(digest(await workspace.patch(['file.txt'],1024*1024)),digest(patch));
    } finally { await workspace.dispose(); }
    const plan = parsePlan({ title:'One verified change',provider:'test',model:'fixture',defaultEffort:'low',concurrency:1,nodes:[
      {id:'write',title:'Write',task:'Change file.txt',expectedResult:'Change',dependsOn:[],mode:overrides.mode??'write',...(overrides.mode === 'read'?{}:{writePaths:['file.txt']})},
      {id:'review',title:'Review',task:'Inspect exact evidence',expectedResult:'Verdict',dependsOn:['write'],mode:'review'},
    ],checks:[{id:'tests',image:'sha256:'+'a'.repeat(64),argv:['true']}] });
    const history = await RunHistory.start(root,cwd,'human',{plan,repository:{root:repository.root,base:overrides.base??base},pinnedChecks:[{id:'tests',imageId:'sha256:'+'a'.repeat(64),argv:['true']}]},repository);
    const store = await EvidenceStore.create(plan.limits!.maxResultBytesTotal!,history.directory);
    const diff = await store.save('diff','diff',patch,'patch');
    const records=[];
    for (const node of plan.nodes) {
      const output=await store.save(`node-${node.id}-result`,'result','fixture result','txt',node.id);
      records.push({nodeId:node.id,status:'completed',inputComplete:true,resultRef:output.ref});
    }
    const report: Parameters<EvidenceStore['finish']>[0] = { state:overrides.state??'completed',verification:{status:overrides.verification??'passed',reason:'Synthetic trusted-host fixture',scope:'Fixture only',snapshotHash,checks:[{id:'tests',status:'passed',exitCode:0,cleanup:true,snapshotHash,imageId:'sha256:'+'a'.repeat(64),argv:['true']}],reviewer:'review',review:{verdict:overrides.verdict??'pass',evidenceRefs:[diff.ref],findings:[]}},patch:{state:overrides.patchState??'ready_for_manual_integration',path:diff.path,sha256:diff.sha256,paths:['file.txt']},nodes:records };
    await history.commit(await store.finish(report));
    return {id:history.identity.id,directory:history.directory,head};
  };
  const closeData = (head: string, merge: string) => ({ prUrl:'https://github.com/owner/repo/pull/1',head,merge,ciUrl:'https://github.com/owner/repo/actions/runs/1',workflow:'Acceptance',checkedOutCommit:merge,ciSucceeded:true,acceptanceChecks:[results,results] });
  return {cwd,root,spec,results,base,git,open,makeRun,closeData,advance,get:()=>campaign};
}

test('N is positive, general, exact-scope authorization; dirty/non-Git sources and unknown authority are rejected', async t => {
  const f=await fixture(t,12); assert.equal(f.get().state.authorization.maxIterations,12);
  for(const n of [0,-1,1.5,NaN,Number.MAX_SAFE_INTEGER+1]) await assert.rejects(()=>Campaign.create(f.root,f.cwd,'human',n,f.spec),/positive safe/);
  for(const spec of [{...f.spec,autoMerge:true},{...f.spec,token:'not allowed'},{...f.spec,allowedPaths:['../escape']},{...f.spec,allowedPaths:['.github/workflows/x.yml']},{...f.spec,deadline:1},{...f.spec,acceptancePaths:['elsewhere.txt']}]) await assert.rejects(()=>Campaign.create(f.root,f.cwd,'human',1,spec));
  await fs.writeFile(join(f.cwd,'file.txt'),'dirty'); await assert.rejects(()=>Campaign.create(f.root,f.cwd,'human',1,f.spec),/unchanged/);
  await assert.rejects(()=>Campaign.create(f.root,join(f.cwd,'..'),'human',1,f.spec),/Git operation failed/);
});

test('one complete assisted iteration binds a sealed review, PR head tree, merge and acceptance cleanup; no effects are launched', async t => {
  const f=await fixture(t); await f.open(); const run=await f.makeRun();
  await f.advance('link',{candidateChecks:[f.results,f.results]},run.id);
  f.git('merge','--no-ff','-m','Merge manually',run.head); const merge=f.git('rev-parse','HEAD').toString().trim();
  await fs.writeFile(join(f.cwd,'cleanup.txt'),'accepted\n');f.git('add','.');f.git('commit','-qm','Acceptance cleanup');
  const refs=f.git('for-each-ref').toString(), accepted=f.git('rev-parse','HEAD').toString().trim();
  const closed=await f.advance('close',f.closeData(run.head,merge));
  assert.equal(closed.state.status,'completed');assert.equal(closed.state.closed,1);assert.equal(closed.state.expectedBase,accepted);
  assert.equal(f.git('for-each-ref').toString(),refs);
  await assert.rejects(()=>f.open(),/stopped|terminal/);
  const loaded=await Campaign.load(f.root,f.cwd,closed.state.authorization.id);assert.deepEqual(loaded.state,closed.state);
});

test('the next iteration waits for closure and opens only on the preceding accepted base', async t => {
  const f=await fixture(t,12);await f.open();const run=await f.makeRun();
  await f.advance('link',{candidateChecks:[f.results,f.results]},run.id);
  await assert.rejects(()=>f.open(),/Previous iteration/);
  f.git('merge','--no-ff','-m','Human merge',run.head);const merge=f.git('rev-parse','HEAD').toString().trim();
  await f.advance('close',f.closeData(run.head,merge));assert.equal(f.get().state.status,'active');
  await f.open();assert.equal(f.get().state.expectedBase,merge);assert.equal(f.get().state.closed,1);
  await assert.rejects(()=>f.advance('link',{candidateChecks:[f.results,f.results]},run.id),/Link requires|unused run/);
});

test('ordering, exact checks, repetition and topic scope fail closed without ledger writes', async t => {
  const f=await fixture(t);
  await assert.rejects(()=>f.advance('close',f.closeData(f.base,f.base)),/Linked evidence/);
  await assert.rejects(()=>f.advance('open',{topic:'two',purpose:'scope',files:['other.txt'],entryChecks:f.results}),/scope/);
  await assert.rejects(()=>f.advance('open',{topic:'one',purpose:'checks',files:['file.txt'],entryChecks:[]}),/Invalid campaign/);
  await f.open(); await assert.rejects(()=>f.open(),/Previous iteration/); await assert.rejects(()=>f.advance('finish',{reason:'No topic'}),/open iteration/);
  const run=await f.makeRun();const before=await fs.readdir(f.get().directory);
  await assert.rejects(()=>f.advance('link',{candidateChecks:[f.results,[{...f.results[0],result:'Different'}]]},run.id),/differ/);
  assert.deepEqual(await fs.readdir(f.get().directory),before);
});

for(const overrides of [{state:'failed'},{verification:'unverified'},{verdict:'fail'},{patchState:'declined'},{base:'0'.repeat(40)}] as const) {
  test(`rejects unsuitable sealed evidence ${JSON.stringify(overrides)}`,async t=>{
    const f=await fixture(t);await f.open();const run=await f.makeRun(overrides);
    await assert.rejects(()=>f.advance('link',{candidateChecks:[f.results,f.results]},run.id),/Link requires/);
  });
}

test('tampered/unsealed runs, stale bases and dirty acceptance cannot close an iteration',async t=>{
  const f=await fixture(t);await f.open();const run=await f.makeRun();
  await f.advance('link',{candidateChecks:[f.results,f.results]},run.id);
  await fs.writeFile(join(f.cwd,'file.txt'),'dirty');
  await assert.rejects(()=>f.advance('close',f.closeData(run.head,run.head)),/unchanged/);
  f.git('checkout','--','file.txt');
  await fs.appendFile(join(run.directory,'manifest.json'),'tampered');
  await assert.rejects(()=>f.advance('close',f.closeData(run.head,run.head)),/not valid/);
});

test('a foreign PR/CI, mismatched checkout, extra cleanup or mismatched merge tree is rejected',async t=>{
  const f=await fixture(t);await f.open();const run=await f.makeRun();await f.advance('link',{candidateChecks:[f.results,f.results]},run.id);
  f.git('merge','--no-ff','-m','Merge manually',run.head);const merge=f.git('rev-parse','HEAD').toString().trim();
  const valid=f.closeData(run.head,merge);
  for(const value of [{...valid,prUrl:'https://github.com/else/repo/pull/1'},{...valid,ciUrl:'https://github.com/owner/repo/actions/runs/1?token=bad'},{...valid,checkedOutCommit:f.base},{...valid,acceptanceChecks:[f.results,[{...f.results[0],result:'Mismatch'}]]}]) await assert.rejects(()=>f.advance('close',value));
  await fs.writeFile(join(f.cwd,'extra.txt'),'unreviewed');f.git('add','.');f.git('commit','-qm','Foreign change');
  await assert.rejects(()=>f.advance('close',valid),/scope/);
  await assert.rejects(()=>f.advance('close',{...valid,merge:f.git('rev-parse','HEAD').toString().trim(),checkedOutCommit:f.git('rev-parse','HEAD').toString().trim()}),/Merge tree differs/);
});

test('post-merge rename into acceptance scope cannot hide an out-of-scope deletion',async t=>{
  const f=await fixture(t);
  await fs.writeFile(join(f.cwd,'outside.txt'),'contents shared with acceptance file\n');
  f.git('add','.');f.git('commit','-qm','Updated baseline');
  const baseline=f.git('rev-parse','HEAD').toString().trim();
  f.git('mv','outside.txt','accepted.txt');f.git('commit','-qm','Rename outside scope');
  const accepted=f.git('rev-parse','HEAD').toString().trim();
  f.git('config','diff.renames','true');
  assert.equal(f.git('diff','--name-only',baseline,accepted,'--').toString().trim(),'accepted.txt');
  const evidence=await campaignCommitEvidence(f.cwd,baseline,baseline,baseline,accepted);
  assert.ok(evidence.acceptancePaths.includes('outside.txt'));
  assert.ok(evidence.changedPaths.includes('outside.txt'));
});

test('snapshot identity survives object abbreviation and diff-format configuration changes',async t=>{
  const f=await fixture(t);await f.open();const run=await f.makeRun();
  await f.advance('link',{candidateChecks:[f.results,f.results]},run.id);
  f.git('merge','--no-ff','-m','Human merge',run.head);const merge=f.git('rev-parse','HEAD').toString().trim();
  for(const [key,value] of [['core.abbrev','40'],['diff.noprefix','true'],['diff.mnemonicPrefix','true'],['diff.algorithm','histogram'],['diff.context','0']]) f.git('config',key!,value!);
  assert.equal((await f.advance('close',f.closeData(run.head,merge))).state.status,'completed');
});

test('in-scope unreviewed PR contents are rejected by the independently built host snapshot',async t=>{
  const f=await fixture(t);await f.open();const run=await f.makeRun();
  await f.advance('link',{candidateChecks:[f.results,f.results]},run.id);
  await fs.writeFile(join(f.cwd,'file.txt'),'unreviewed in-scope content\n');f.git('add','.');f.git('commit','-qm','Unreviewed head');
  const head=f.git('rev-parse','HEAD').toString().trim();
  await assert.rejects(()=>f.advance('close',f.closeData(head,head)),/PR head snapshot differs/);
  assert.equal(f.get().state.closed,0);
});

test('host and commit snapshots use the same locale-independent path ordering',async t=>{
  const f=await fixture(t);const repo=await inspectRepository(f.cwd);const workspace=await WriteWorkspace.create(repo);
  try {
    t.mock.method(String.prototype,'localeCompare',()=>{throw new Error('Locale-dependent ordering used');});
    const host=await workspace.snapshot(['file.txt']);
    const commit=await campaignCommitEvidence(f.cwd,f.base,f.base,f.base,f.base);
    assert.equal(commit.snapshotHash,host.hash);
  } finally { await workspace.dispose(); }
});

test('a backwards clock cannot publish an unreadable event or prevent an explicit stop',async t=>{
  const f=await fixture(t);await f.open();const previous=f.get().state.entries.at(-1)!.at;
  t.mock.method(Date,'now',()=>previous-60_000);
  const stopped=await f.advance('stop',{reason:'Clock adjusted backwards',outcome:'cancelled'});
  assert.equal(stopped.state.status,'stopped');assert.equal(stopped.state.entries.at(-1)!.at,previous);
  assert.equal((await Campaign.load(f.root,f.cwd,stopped.state.authorization.id)).state.status,'stopped');
});

test('unused iteration slots finish early; stop is durable and has no resume',async t=>{
  const f=await fixture(t,20); const finished=await f.advance('finish',{reason:'No substantive topic fits.'});
  assert.equal(finished.state.status,'completed_early');assert.equal(finished.state.closed,0);
  await assert.rejects(()=>f.open(),/stopped/);
  const other=await Campaign.create(f.root,f.cwd,'human',20,f.spec);
  const stopped=await other.append(await other.prepare('stop',{reason:'Uncertain remote state',outcome:'uncertain'}),'human');
  assert.equal((await Campaign.load(f.root,f.cwd,stopped.state.authorization.id)).state.status,'stopped');
  await assert.rejects(()=>stopped.prepare('open',{}),/stopped/);
});

test('a second open confirmation from the same ledger revision cannot publish after the first', async t => {
  const f = await fixture(t, 2);
  const alice = f.get(), id = alice.state.authorization.id;
  const bob = await Campaign.load(f.root, f.cwd, id);
  const topic = { topic: 'Alice’s topic', purpose: 'Exercise the TLC counterexample.', files: ['file.txt'], entryChecks: f.results };
  const [first, stale] = await Promise.all([
    alice.prepare('open', topic), bob.prepare('open', { ...topic, topic: 'Bob’s topic' }),
  ]);
  await alice.append(first, 'alice');
  await assert.rejects(() => bob.append(stale, 'bob'), /Campaign changed during confirmation/);
  const { state } = await Campaign.load(f.root, f.cwd, id);
  assert.deepEqual(state.entries.map(entry => entry.event.kind), ['open']);
  assert.equal(state.current?.open.topic, topic.topic);
});

test('concurrent/stale confirmation writes once, corrupted entry/gaps/permissions never restore as accepted',async t=>{
  const f=await fixture(t);const old=f.get(),event=await old.prepare('finish',{reason:'No topic'});
  const results=await Promise.allSettled([old.append(event,'a'),old.append(event,'b')]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const file=join(old.directory,'event-000001.json');await fs.appendFile(file,'broken');
  await assert.rejects(()=>Campaign.load(f.root,f.cwd,old.state.authorization.id));
  const g=await fixture(t);await g.open();await fs.rename(join(g.get().directory,'event-000001.json'),join(g.get().directory,'event-000002.json'));
  await assert.rejects(()=>Campaign.load(g.root,g.cwd,g.get().state.authorization.id),/gap/);
});

test('interrupted staging is not an event and loaded authorization invariants are rechecked',async t=>{
  const f=await fixture(t);await fs.writeFile(join(f.get().directory,'.pending-'+'1'.repeat(36)),'partial',{mode:0o600});
  assert.equal((await Campaign.load(f.root,f.cwd,f.get().state.authorization.id)).state.entries.length,0);
  await f.advance('finish',{reason:'No topic'});assert.equal(f.get().state.status,'completed_early');
  const g=await fixture(t);const file=join(g.get().directory,'authorization.json');const auth=JSON.parse(await fs.readFile(file,'utf8'));
  auth.spec.acceptancePaths=['outside.txt'];await fs.writeFile(file,JSON.stringify(auth));
  await assert.rejects(()=>Campaign.load(g.root,g.cwd,g.get().state.authorization.id),/Acceptance paths exceed scope/);
});

test('valid-JSON tail edits, unsafe permissions and stale session guards fail closed',async t=>{
  const f=await fixture(t);await f.advance('finish',{reason:'Original reason'});
  const file=join(f.get().directory,'event-000001.json');const entry=JSON.parse(await fs.readFile(file,'utf8'));
  entry.event.human.reason='Changed reason';await fs.writeFile(file,JSON.stringify(entry));
  await assert.rejects(()=>Campaign.load(f.root,f.cwd,f.get().state.authorization.id),/chain\/order changed/);
  const g=await fixture(t);const e=await g.get().prepare('finish',{reason:'No topic'});
  await assert.rejects(()=>g.get().append(e,'human',()=>false),/Session\/project changed/);
  assert.equal((await fs.readdir(g.get().directory)).length,1);
  await fs.chmod(join(g.get().directory,'authorization.json'),0o644);
  await assert.rejects(()=>Campaign.load(g.root,g.cwd,g.get().state.authorization.id),/permissions/);
});

test('deadline and runtime changes do not resume execution; manual stop still works',async t=>{
  const f=await fixture(t);const path=join(f.get().directory,'authorization.json');
  const auth=JSON.parse(await fs.readFile(path,'utf8'));auth.runtime='f'.repeat(64);await fs.writeFile(path,JSON.stringify(auth));
  let c=await Campaign.load(f.root,f.cwd,auth.id);assert.equal(c.state.status,'controller_changed');
  await assert.rejects(()=>c.prepare('open',{}),/controller changed/);
  c=await c.append(await c.prepare('stop',{outcome:'cancelled',reason:'Stop changed controller'}),'human');assert.equal(c.state.status,'stopped');
  const expired=await Campaign.create(f.root,f.cwd,'human',1,{...f.spec,deadline:Date.now()+100});
  await new Promise(resolve=>setTimeout(resolve,120));
  const e=await Campaign.load(f.root,f.cwd,expired.state.authorization.id);assert.equal(e.state.status,'expired');
  await assert.rejects(()=>e.prepare('open',{}),/expired/);
  assert.equal((await e.append(await e.prepare('stop',{outcome:'cancelled',reason:'Expired'}),'human')).state.status,'stopped');
});

test('file-backed commands open, link and close only after explicit human confirmation',async t=>{
  const f=await fixture(t),id=f.get().state.authorization.id;
  const form='../form with spaces.json', file=join(f.cwd,form);
  const write=(value:unknown)=>fs.writeFile(file,JSON.stringify(value));
  const notices:string[]=[], summaries:string[]=[];let confirmed=true;
  const ctx={cwd:f.cwd,sessionManager:{getSessionId:()=> 'human'},ui:{editor:()=>assert.fail('Imported forms must not open the editor'),confirm:async (_title:string, summary:string)=>{summaries.push(summary);return confirmed;},notify:(s:string)=>notices.push(s)}} as unknown as ExtensionContext;
  await write({topic:'One topic',purpose:'Exercise the real command wrapper.',files:['file.txt'],entryChecks:f.results});
  await campaignCommand(f.root,`open ${id} --from ${form}`,ctx,()=>true);
  assert.match(summaries.at(-1)!,/Topic: One topic[\s\S]*Entry checks:[\s\S]*tests: passed/);
  const run=await f.makeRun();await write({candidateChecks:[f.results,f.results]});
  await campaignCommand(f.root,`link ${id} ${run.id} --from ${file}`,ctx,()=>true);
  assert.match(summaries.at(-1)!,/Manifest: [a-f0-9]{64}/);
  f.git('merge','--no-ff','-m','Manual merge',run.head);const merge=f.git('rev-parse','HEAD').toString().trim();
  await write(f.closeData(run.head,merge));const refs=f.git('for-each-ref').toString();
  confirmed=false;await campaignCommand(f.root,`close ${id} --from ${form}`,ctx,()=>true);
  assert.equal((await Campaign.load(f.root,f.cwd,id)).state.closed,0);
  confirmed=true;await campaignCommand(f.root,`close ${id} --from ${form}`,ctx,()=>true);
  assert.match(summaries.at(-1)!,/CI: Acceptance passed[\s\S]*Local accepted commit:/);
  assert.equal((await Campaign.load(f.root,f.cwd,id)).state.status,'completed');
  assert.equal(f.git('for-each-ref').toString(),refs);
  assert.ok(notices.some(n=>n.includes('completed; closed 1/1')));
});

test('new form import rejects invalid input and saves only the reviewed bytes after confirmation',async t=>{
  const f=await fixture(t), form='../campaign.json', file=join(f.cwd,form);
  const project=await Campaign.project(f.root,f.cwd),before=await fs.readdir(project);
  let confirmed=false, dialogs=0;
  const ctx={cwd:f.cwd,sessionManager:{getSessionId:()=> 'human'},ui:{editor:()=>assert.fail('Imported forms must not open the editor'),confirm:async (_title:string, summary:string)=>{
    dialogs++;assert.match(summary,/Target: owner\/repo \/ main/);assert.match(summary,/Allowed paths: file.txt, cleanup.txt/);
    if (confirmed) await fs.writeFile(file,JSON.stringify({...f.spec,intent:'Not reviewed'}));
    return confirmed;
  },notify:()=>{}}} as unknown as ExtensionContext;
  const command=(args:string)=>campaignCommand(f.root,args,ctx,()=>true);
  await assert.rejects(()=>command('new 1 --from'),/requires a file path/);
  await assert.rejects(()=>command('list --from ../campaign.json'),/requires a file path and a campaign mutation command/);
  await assert.rejects(()=>command('new 1 --from ..'),/regular file/);
  await fs.writeFile(file,Buffer.alloc(256*1024+1));
  await assert.rejects(()=>command(`new 1 --from ${form}`),/256 KiB/);
  await fs.writeFile(file,'{"intent":"broken\ntext"}');
  await assert.rejects(()=>command(`new 1 --from ${form}`),/Invalid campaign form JSON/);
  await fs.writeFile(file,JSON.stringify({...f.spec, approved:true}));
  await assert.rejects(()=>command(`new 1 --from ${form}`),/Invalid campaign data/);
  assert.equal(dialogs,0);
  await fs.writeFile(file,JSON.stringify(f.spec));
  await command(`new 1 --from ${form}`);
  assert.deepEqual(await fs.readdir(project),before);
  confirmed=true;
  await command(`new 1 --from ${form}`);
  const [id]=(await fs.readdir(project)).filter(id=>!before.includes(id));
  assert.equal((await Campaign.load(f.root,f.cwd,id!)).state.authorization.spec.intent,f.spec.intent);
  assert.equal(dialogs,2);
});

test('TUI cancellation and session change save nothing; status is explicitly assisted with human-attested remote effects',async t=>{
  const f=await fixture(t);let edited=JSON.stringify(f.spec),confirmed=false,valid=true;const notices:string[]=[];
  const ctx={cwd:f.cwd,sessionManager:{getSessionId:()=> 'human'},ui:{editor:async(_title:string,prefill:string)=>_title.startsWith('Assisted campaign status')?(notices.push(prefill),undefined):edited,confirm:async()=>confirmed,notify:(s:string)=>notices.push(s)}} as unknown as ExtensionContext;
  const project=await Campaign.project(f.root,f.cwd),before=await fs.readdir(project);
  await campaignCommand(f.root,'new 5',ctx,()=>valid);assert.deepEqual(await fs.readdir(project),before);
  confirmed=true;valid=false;await assert.rejects(()=>campaignCommand(f.root,'new 5',ctx,()=>valid),/Session\/project changed/);
  assert.deepEqual(await fs.readdir(project),before);
  await campaignCommand(f.root,`status ${f.get().state.authorization.id}`,ctx,()=>true);
  assert.match(notices[0]!,/ASSISTED ONLY/);assert.match(notices[0]!,/NOT FORGE-VERIFIED/);
});
