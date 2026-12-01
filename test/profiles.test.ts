import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { classifyPlan, nodeModel, parsePlan, type WorkflowPlan, type WorkflowNode } from '../src/plan.ts';
import { RevisionBook } from '../src/revisions.ts';
import { profilePreference, saveProfilePreferences } from '../src/profile-preferences.ts';
import { digest } from '../src/evidence.ts';

const profile = {provider:'test',model:'small',effort:'off' as const};
const node = (id:string,level:'low'|'medium'|'high'='low'):WorkflowNode => ({id,title:id,task:`Explore ${id}`,expectedResult:'Text',dependsOn:[],reasoning:{level,reason:'Task-specific reasoning requirement.'}});
const base = (nodes:WorkflowNode[]):WorkflowPlan => ({title:'Profiles',provider:'legacy',model:'legacy-model',defaultEffort:'low',concurrency:1,nodes});

test('profile resolution is per category, independent of role and legacy globals; legacy history remains valid',()=>{
  const nodes=[{...node('complex-read','high'),mode:'read' as const},{...node('simple-write'),mode:'write' as const,writePaths:['file.txt']}];
  const plan=parsePlan({...base(nodes),profiles:{low:profile,high:{provider:'other',model:'large',effort:'medium'}}});
  assert.deepEqual(nodeModel(plan,plan.nodes[0]!),{provider:'other',model:'large',effort:'medium'});
  assert.deepEqual(nodeModel(plan,plan.nodes[1]!),profile);
  const legacy=base([{...node('old'),reasoning:undefined,effort:'high'}]);assert.deepEqual(nodeModel(legacy,legacy.nodes[0]!),{provider:'legacy',model:'legacy-model',effort:'high'});
});
test('profile validation rejects unmapped categories, missing classification, effort escape and unsafe model identifiers',()=>{
  for(const value of [
    {...base([node('n','high')]),profiles:{low:profile}},
    {...base([{...node('n'),reasoning:undefined}]),profiles:{low:profile}},
    {...base([{...node('n'),effort:'high'}]),profiles:{low:profile}},
    {...base([node('n')]),profiles:{low:{...profile,model:'-bad'}}},
    {...base([node('n')]),profiles:{low:{...profile,provider:'bad\nprovider'}}},
    {...base([node('n')]),profiles:{extreme:profile}},
    {...base([{...node('n'),reasoning:{level:'low',reason:'\x1b[2J'}}]),profiles:{low:profile}},
  ])assert.throws(()=>parsePlan(value));
});
test('classification fallback is explicitly provisional; explicit categories are preserved and supplied mappings are not authority',()=>{
  const initial={...base([{...node('n'),reasoning:undefined,effort:'high' as const}]),profiles:{high:{...profile,effort:'high' as const}}};
  const p=classifyPlan(initial);assert.equal(p.profiles,undefined);assert.equal(p.nodes[0]!.reasoning!.level,'high');assert.match(p.nodes[0]!.reasoning!.reason,/provisional/);
  assert.equal(classifyPlan(base([node('reader','high')])).nodes[0]!.reasoning!.level,'high');
});
test('dynamic nodes may only resolve already approved category mappings; no mapping expansion or attempted writer replay',()=>{
  const p=parsePlan({...base([node('reader')]),maxRevisions:1,profiles:{low:profile}});
  assert.throws(()=>new RevisionBook(p).propose(JSON.stringify({addNodes:[node('new','high')],replaceNodes:[]}),[{id:'reader',state:'completed'}],4),/Missing approved/);
  assert.throws(()=>new RevisionBook(p).propose(JSON.stringify({addNodes:[node('new')],replaceNodes:[],profiles:{high:profile}}),[{id:'reader',state:'completed'}],4),/exact JSON/);
  const book=new RevisionBook(p);const revision=book.propose(JSON.stringify({addNodes:[node('new')],replaceNodes:[]}),[{id:'reader',state:'completed'}],4);book.accept(revision);assert.deepEqual(nodeModel(revision.plan,revision.plan.nodes[1]!),profile);
  const writer={...node('write'),mode:'write' as const,writePaths:['file.txt']};const w=parsePlan({...base([writer]),maxRevisions:1,profiles:{low:profile}});
  assert.throws(()=>new RevisionBook(w).propose(JSON.stringify({addNodes:[],replaceNodes:[{...writer,task:'Retry'}]}),[{id:'write',state:'completed'}],4),/already attempted/);
});
test('preferences are private suggestions per canonical project/category, preserve absent categories and reject corrupt/symlink files',async t=>{
  const dir=await fs.mkdtemp(join(tmpdir(),'pi-profile-preferences-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const root=join(dir,'history'),a=join(dir,'a'),b=join(dir,'b');await fs.mkdir(a);await fs.mkdir(b);
  assert.equal(await profilePreference(root,a,'low'),undefined);
  await saveProfilePreferences(root,a,{low:profile,high:{provider:'test',model:'large',effort:'high'}});
  await saveProfilePreferences(root,a,{low:{...profile,effort:'minimal'}});
  assert.equal((await profilePreference(root,a,'high'))!.model,'large');assert.equal((await profilePreference(root,a,'low'))!.effort,'minimal');assert.equal(await profilePreference(root,b,'low'),undefined);
  const alias=join(dir,'alias');await fs.symlink(a,alias);assert.deepEqual(await profilePreference(root,alias,'high'),await profilePreference(root,a,'high'));
  const path=join(root,'preferences',digest(await fs.realpath(a)),'low.json');assert.equal((await fs.stat(path)).mode&0o777,0o600);
  await fs.writeFile(path,'{"version":99}');await assert.rejects(()=>profilePreference(root,a,'low'),/Invalid category preference/);
  await fs.rm(path);await fs.symlink(join(root,'preferences',digest(await fs.realpath(a)),'high.json'),path);await assert.rejects(()=>profilePreference(root,a,'low'));
});
