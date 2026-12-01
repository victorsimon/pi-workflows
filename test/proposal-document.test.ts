import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { dirname } from 'node:path';
import { parsePlan, classifyPlan } from '../src/plan.ts';
import { renderProposal, writeProposalDocument, verifyProposalDocument } from '../src/proposal-document.ts';

const plan = () => classifyPlan(parsePlan({title:'Readable DAG',provider:'test',model:'model',defaultEffort:'low',concurrency:1,limits:{maxAgents:1},nodes:[{id:'read',title:'Read data',task:'Read the data.\n```\n# untrusted task text',expectedResult:'Facts',dependsOn:[]}]}));
test('proposal is a private Markdown file with readable tasks/configuration and safely fenced task data',async t=>{
  const p=plan(),doc=await writeProposalDocument(p);t.after(()=>fs.rm(dirname(doc.path),{recursive:true,force:true}));
  assert.match(doc.path,/pi-workflows-proposal-.*\/plan\.md$/);assert.equal((await fs.stat(doc.path)).mode&0o777,0o600);
  const text=(await verifyProposalDocument(doc)).toString();assert.match(text,/## DAG y tareas/);assert.match(text,/### read/);assert.match(text,/````\nRead the data/);assert.match(text,/## Límites/);assert.match(text,/pendientes de selección/);
  p.profiles={low:{provider:'test',model:'approved',effort:'medium'}};
  const final=await writeProposalDocument(p,'Approved pinned checks and warning.',doc);assert.equal(final.path,doc.path);assert.notEqual(final.sha256,doc.sha256);
  assert.match((await verifyProposalDocument(final)).toString(),/approved/);assert.match(renderProposal(p,'Risk and budget conditions'),/Risk and budget conditions/);
  await assert.rejects(()=>verifyProposalDocument(doc),/changed/);
});
test('modified or replaced Markdown cannot authorize a different document',async t=>{
  const doc=await writeProposalDocument(plan());t.after(()=>fs.rm(dirname(doc.path),{recursive:true,force:true}));
  await fs.writeFile(doc.path,'fake safe-looking scope');await assert.rejects(()=>verifyProposalDocument(doc),/changed/);
});
