import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { EvidenceStore } from '../src/evidence.ts';
import { dependencyContext, type WorkflowNode } from '../src/plan.ts';
import { executeDag } from '../src/dag.ts';
import { prepareInputs, InputTracker, requireCoverage, type InputArtifact } from '../src/inputs.ts';
import { readChunkTool } from '../src/agent-read.ts';
import { runAgent } from '../src/agent.ts';
import { fileURLToPath } from 'node:url';

const consumer:WorkflowNode={id:'consumer',title:'Consumer',task:'Analyze all data.',expectedResult:'Report',dependsOn:['source']};
async function fixture(t:TestContext,text='x'.repeat(60000)+'TAIL_MUST_KEEP') {
  const directory=await fs.mkdtemp(join(tmpdir(),'pi-required-input-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const store=await EvidenceStore.create(1000000,directory);const artifact=await store.save('source-v1','result',text);
  return {directory,store,artifact,text};
}
async function read(input:InputArtifact,offset:number,cwd:string) {
  const args={path:input.path,offset},id=`${input.id}-${offset}`;
  const result=await readChunkTool.execute(id,args,new AbortController().signal,undefined,{cwd} as ExtensionToolContext);
  return {start:{type:'tool_execution_start',toolCallId:id,toolName:'read_chunk',args},end:{type:'tool_execution_end',toolCallId:id,isError:false,result},result};
}

test('reported lengths are delivered whole or referenced, never a power-of-two prefix',async t=>{
  for(const length of [10823,11680,26616]){
    const f=await fixture(t,'x'.repeat(length-14)+'TAIL_MUST_KEEP');
    const context=dependencyContext(consumer,new Map([['source',f.text]]),undefined,new Map([['source',f.artifact]]));
    assert.match(context.task,/complete-artifact-required/);assert.match(context.task,/source-v1@/);assert.doesNotMatch(context.task,/"truncated":true/);
    const prepared=await prepareInputs(context.task,context.inputs);assert.equal(prepared.inputs[0]!.bytes,length);
    if(prepared.required.length) assert.equal(prepared.required[0]!.sha256,f.artifact.sha256);else assert.match(prepared.task,/TAIL_MUST_KEEP/);
  }
});
test('large native single-line blind spot is resolved by bounded read_chunk including UTF-8/BOM and tail',async t=>{
  const f=await fixture(t,'\ufeff'+('á😀\n"\\'.repeat(15000))+'TAIL_MUST_KEEP');
  const tracker=await InputTracker.create([f.artifact]);let offset=0;let full='';
  while(offset<f.artifact.bytes){const chunk=await read(f.artifact,offset,f.directory);assert.ok(Buffer.byteLength(chunk.result.content[0]?.type === 'text' ? chunk.result.content[0].text : '')<51200);tracker.observe(chunk.start,f.directory);tracker.observe(chunk.end,f.directory);full+=chunk.result.details.content;assert.ok(chunk.result.details.nextOffset>offset);offset=chunk.result.details.nextOffset;}
  assert.equal(full,f.text);requireCoverage([f.artifact],tracker.coverage());assert.equal(tracker.coverage()[0]!.ranges.length,1);
});
test('coverage rejects claims, prefixes, errors, wrong bytes, gaps and changed source hashes',async t=>{
  const f=await fixture(t);const tracker=await InputTracker.create([f.artifact]);const first=await read(f.artifact,0,f.directory);
  assert.throws(()=>requireCoverage([f.artifact],[]),/incomplete/);
  tracker.observe(first.start,f.directory);tracker.observe({...first.end,isError:true},f.directory);assert.throws(()=>requireCoverage([f.artifact],tracker.coverage()),/incomplete/);
  tracker.observe(first.start,f.directory);tracker.observe(first.end,f.directory);assert.throws(()=>requireCoverage([f.artifact],tracker.coverage()),/incomplete/);
  const last=await read(f.artifact,16384,f.directory);tracker.observe(last.start,f.directory);tracker.observe(last.end,f.directory);assert.throws(()=>requireCoverage([f.artifact],tracker.coverage()),/incomplete/);
  const wrong={...first.end,result:{content:[{type:'text',text:JSON.stringify({...first.result.details,content:'fake'})}]}};const fresh=await InputTracker.create([f.artifact]);fresh.observe(first.start,f.directory);fresh.observe(wrong,f.directory);assert.equal(fresh.coverage()[0]!.ranges.length,0);
  await fs.writeFile(f.artifact.path,'changed');await assert.rejects(()=>prepareInputs('Read',[],[f.artifact]),/changed/);
});
test('artifact refs bind exact outputs/versions and revisions cannot reuse old output metadata',async t=>{
  const f=await fixture(t);
  assert.throws(()=>dependencyContext(consumer,new Map([['source','new result']]),undefined,new Map([['source',f.artifact]])),/version mismatch/);
  const result=await executeDag({title:'Reference scheduler',provider:'test',model:'test',defaultEffort:'off',concurrency:1,nodes:[{...consumer,id:'source',dependsOn:[]},consumer]},async(node,task,inputs)=>{if(node.id==='source')return f.text;assert.equal(inputs[0]!.sha256,f.artifact.sha256);assert.match(task,/complete-artifact-required/);return 'complete';},new AbortController().signal,()=>{},undefined,async(_node,text)=>text===f.text?f.artifact:f.store.save('consumer','result',text));
  assert.ok(result.every(n=>n.state==='completed'));
});
test('malformed Unicode dependencies cannot be normalized silently while retaining different source data',()=>{
  assert.throws(()=>dependencyContext(consumer,new Map([['source','bad\ud800data']])),/Malformed Unicode/);
});

test('typed large JSON uses validated full artifacts rather than blocking solely on its inline size',async t=>{
  const f=await fixture(t,JSON.stringify({value:'x'.repeat(30000)+'TAIL_MUST_KEEP'}));
  const context=dependencyContext(consumer,new Map([['source',f.text]]),new Map([['source',{fields:[{name:'value',type:'string'}]}]]),new Map([['source',f.artifact]]));
  assert.match(context.task,/complete-artifact-required/);assert.equal(context.inputs[0]!.ref,f.artifact.ref);
});
for(const mode of ['input-complete','input-partial','input-error','input-wrong'])test(`real RPC input receipt validation: ${mode}`,async t=>{
  const f=await fixture(t);const task=`case:${mode}\n${JSON.stringify([f.artifact])}`;
  const operation=()=>runAgent({task,cwd:f.directory,provider:'test',model:'test',cliPath:fileURLToPath(new URL('./fixtures/pi-rpc.mjs',import.meta.url)),timeoutMs:5000,requiredInputs:[f.artifact]});
  if(mode==='input-complete'){const result=await operation();assert.equal(result.inputCoverage![0]!.complete,true);}else await assert.rejects(operation,/Required input delivery incomplete/);
});
