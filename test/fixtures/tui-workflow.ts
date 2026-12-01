// Native TUI smoke fixture only: fake models and delegates, never provider calls.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listJobs, readState } from '../../src/supervisor.ts';
import { getAgentDir, type ExtensionAPI, type ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { loadHistory } from '../../src/history.ts';
import workflows from '../../src/index.ts';
import { digest } from '../../src/evidence.ts';
import { benchmarkReport } from '../../src/benchmark.ts';
import { profilePreference } from '../../src/profile-preferences.ts';
import { withInputDelivery } from './input-delivery.ts';

export default function smoke(pi: ExtensionAPI): void {
  let graph: any, backgroundResult: any, autoTool: any;
  let active = 0, maximum = 0;
  workflows({ ...pi, registerTool(definition: any) {
    if (definition.name === 'workflow_run') graph = definition;
    if (definition.name === 'workflow_result') backgroundResult = definition;
    if (definition.name === 'workflow_auto') autoTool = definition;
    pi.registerTool(definition);
  } } as ExtensionAPI, withInputDelivery(async options => {
    active++; maximum = Math.max(maximum, active);
    try {
      options.onEvent?.({ type: 'configured', provider: options.provider, model: options.model, effort: options.effort! });
      options.onEvent?.({ type: 'started' });
      options.onProgress?.('read');
      let abort!: () => void;
      let timer: ReturnType<typeof setTimeout>;
      try {
        await new Promise<void>((resolve, reject) => {
          timer = setTimeout(resolve, 1_500);
          abort = () => { clearTimeout(timer); reject(options.signal!.reason); };
          options.signal!.addEventListener('abort', abort, { once: true });
          if (options.signal!.aborted) abort();
        });
      } finally { options.signal!.removeEventListener('abort', abort); }
      if (options.task.startsWith('WRITER PROPOSAL MODE')) {
        assert.equal(await fs.readFile(join(options.cwd, 'file.txt'), 'utf8'), 'old\n');
        return { text: '{"changes":[{"path":"file.txt","content":"new\\n"}]}', tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0 };
      }
      if (options.task.startsWith('INDEPENDENT REVIEW')) {
        const evidence = JSON.parse(options.task.split('Required evidence: ')[1]!.split('\n')[0]!);
        const facts = JSON.parse(await fs.readFile(evidence.find((item: any) => item.kind === 'host-checks').path, 'utf8'));
        assert.ok(facts.results.length > 0 && facts.results.every((check: any) => check.status === 'passed' && check.cleanup));
        for (const item of evidence) assert.equal(digest(await fs.readFile(item.path)), item.ref.split('@')[1]);
        return { text: JSON.stringify({ verdict: 'pass', evidenceRefs: evidence.map((item: any) => item.ref), findings: [] }), tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0 };
      }
      if (options.task.startsWith('DAG REVISION PROPOSAL MODE')) {
        return { text: JSON.stringify({ addNodes: [{ reasoning: { level: 'low', reason: 'One bounded finding.' }, id: 'extra', title: 'New stage', task: 'Explore B', expectedResult: 'Text.', dependsOn: ['planner'] }], replaceNodes: [{ reasoning: { level: 'low', reason: 'Summarize the finding.' }, id: 'final', title: 'Final', task: 'FINAL dynamic', expectedResult: 'Text.', dependsOn: ['planner', 'extra'] }] }), tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0 };
      }
      if (options.task.includes('Design findings')) {
        assert.match(options.task, /RESULT_A.*RESULT_B/s);
        return { text: '{"summary":"Propose new file contents."}', tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0 };
      }
      const merge = options.task.startsWith('Merge');
      if (merge) assert.match(options.task, /RESULT_A.*RESULT_B/s);
      return { text: merge ? 'FINAL_RESULT' : options.task.includes('Explore A') ? 'RESULT_A' : 'RESULT_B', tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0 };
    } finally { active--; }
  }), join(getAgentDir(), 'workflows'), { workerFile: fileURLToPath(new URL('./supervisor-worker.ts', import.meta.url)) });
  pi.registerCommand('workflow-profiles-smoke', {
    description:'Test only: three categories, different models, project preferences and recovery',
    async handler(_args,ctx) {
      const model={provider:'smoke',id:'fake',reasoning:true,cost:{input:0,output:0}}, large={...model,id:'fake-large'};
      const nodes=['low','medium','high'].map((level,i)=>({id:`n${i}`,title:`Category ${level}`,task:'Explore A',expectedResult:'Text',dependsOn:[],reasoning:{level,reason:'Explicit smoke category, independent of selected effort.'}}));
      const result=await graph.execute('profiles-smoke',{title:'CATEGORY_PROFILES_SMOKE',defaultEffort:'low',nodes,limits:{maxAgents:3}},undefined,undefined,{...ctx,model,modelRegistry:{getAvailable:()=>[model,large],find:(_p:string,id:string)=>id==='fake-large'?large:model}} as unknown as ExtensionToolContext);
      assert.equal(result.details.state,'completed');assert.equal(result.usage.totalTokens,45);
      const saved=await loadHistory(join(getAgentDir(),'workflows'),ctx.cwd,result.details.runId);assert.deepEqual(saved.warnings,[]);
      assert.deepEqual(saved.runs[0]!.map(r=>[r.model,r.effort,r.effectiveEffort]),[['fake','low','low'],['fake-large','low','low'],['fake','low','low']]);
      assert.equal((await profilePreference(join(getAgentDir(),'workflows'),ctx.cwd,'medium'))!.model,'fake-large');
      ctx.ui.notify('PROFILES_SMOKE_PASSED','info');
    },
  });
  for (const baseline of [false,true]) pi.registerCommand(baseline ? 'workflow-auto-baseline-smoke' : 'workflow-auto-smoke', {
    description: 'Test only: real opt-in/approval UI, fake delegates, paired measurements',
    async handler(_args,ctx) {
      const model = { provider:'smoke',id:'fake',reasoning:true,cost:{input:0,output:0} };
      const result = await autoTool.execute('auto-smoke',{task:'Compare module findings.',areas:['Explore A','Explore B'],defaultEffort:'low',benchmarkCase:'native-auto',baseline,limits:{maxAgents:3,maxTokens:1000}},undefined,undefined,{...ctx,model,modelRegistry:{getAvailable:()=>[model],find:()=>model}} as unknown as ExtensionToolContext);
      assert.equal(result.details.state,'completed');assert.equal(result.details.routing.selected,baseline?'single':'workflow');assert.equal(result.usage.totalTokens,baseline?15:45);
      await fs.writeFile(join(getAgentDir(),'auto-smoke.json'),JSON.stringify({id:result.details.runId}),{mode:0o600});
      if (baseline) {const report=await benchmarkReport(join(getAgentDir(),'workflows'),ctx.cwd,'native-auto');assert.equal(report.pair.comparable,true);assert.equal(report.rows.length,2);assert.ok(report.rows.every(r=>r.assessment===null));}
      ctx.ui.notify(baseline?'AUTO_SMOKE_PASSED':'AUTO_FIRST_PASSED','info');
    },
  });
  pi.registerCommand('workflow-revision-smoke', {
    description: 'Test fixture: generated DAG patch, explicit second TUI approval, no providers',
    async handler(_args, ctx) {
      const model = { provider: 'smoke', id: 'fake', reasoning: true, cost: { input: 0, output: 0 } };
      const result = await graph.execute('revision-smoke', { title: 'DYNAMIC_SMOKE', defaultEffort: 'low', concurrency: 1, maxRevisions: 1, limits: { maxAgents: 5 }, nodes: [
        { id: 'a', title: 'A', task: 'Explore A', expectedResult: 'Text.', dependsOn: [] },
        { id: 'planner', title: 'Planner', task: 'Discover and propose extra work.', expectedResult: 'Revision JSON.', dependsOn: ['a'], mode: 'plan' },
        { id: 'final', title: 'Final', task: 'FINAL initial', expectedResult: 'Text.', dependsOn: ['planner'] },
      ] }, undefined, undefined, { ...ctx, model, modelRegistry: { getAvailable: () => [model], find: () => model } } as unknown as ExtensionToolContext);
      assert.equal(result.details.state, 'completed'); assert.equal(result.details.planVersion, 2);
      assert.equal(result.details.budget.launched, 4); assert.equal(result.usage.totalTokens, 60);
      const saved = await loadHistory(join(getAgentDir(), 'workflows'), ctx.cwd);
      assert.deepEqual(saved.warnings, []); assert.equal(saved.runs[0]!.length, 5);
      assert.ok(saved.runs[0]!.some(record => record.nodeId === 'extra' && record.planVersion === 2));
      assert.equal(saved.runs[0]!.find(record => record.attemptId === 'final-v1')?.validity, 'invalidated');
      ctx.ui.notify('REVISION_SMOKE_PASSED', 'info');
    },
  });
  pi.registerCommand('workflow-background-smoke', {
    description: 'Test fixture: detached read DAG, fake providers only',
    async handler(_args, ctx) {
      const model = { provider: 'smoke', id: 'fake', reasoning: true, cost: { input: 0, output: 0 } };
      const writer = !!process.env.PI_WORKFLOWS_BG_WRITER;
      const dynamic = !!process.env.PI_WORKFLOWS_BG_REVISION;
      const multiple = !!process.env.PI_WORKFLOWS_BG_MULTI;
      const nodes = dynamic ? [
        { id: 'planner', title: 'Planner', task: 'One revision task', expectedResult: 'Revision JSON.', dependsOn: [], mode: 'plan' },
        { id: 'final', title: 'Final', task: 'Initial final', expectedResult: 'Text.', dependsOn: ['planner'] },
      ] : writer ? [
        { id: 'write', title: 'Writer', task: 'Update file.txt.', expectedResult: 'JSON changes.', dependsOn: [], mode: 'write', writePaths: ['file.txt'] },
        ...(multiple ? [{ id: 'second', title: 'Second writer', task: 'Update other.txt.', expectedResult: 'JSON changes.', dependsOn: [], mode: 'write', writePaths: ['other.txt'] }] : []),
        { id: 'review', title: 'Reviewer', task: 'Review evidence.', expectedResult: 'Review JSON.', dependsOn: multiple ? ['write', 'second'] : ['write'], mode: 'review' },
      ] : [
        { id: 'a', title: 'Background A', task: 'Read background A.', expectedResult: 'Text.', dependsOn: [] },
        { id: 'b', title: 'Background B', task: 'Read background B.', expectedResult: 'Text.', dependsOn: [] },
      ];
      const result = await graph.execute('background-smoke', { title: 'BACKGROUND_SMOKE', defaultEffort: 'low', concurrency: 2, background: { onExit: 'continue' }, limits: { maxAgents: dynamic ? 4 : multiple ? 3 : 2, maxDurationSeconds: dynamic || multiple ? 120 : 60 }, ...(dynamic ? { maxRevisions: 1 } : {}), nodes, ...(writer ? { checks: [{ id: 'content', image: 'alpine:latest', argv: ['/bin/sh', '-c', multiple ? 'test "$(cat file.txt)" = new || test "$(cat other.txt)" = new' : "printf 'new\\n' | cmp -s - file.txt"] }] } : {}) }, undefined, undefined, { ...ctx, model, isProjectTrusted: () => true, modelRegistry: { getAvailable: () => [model], find: () => model } } as unknown as ExtensionToolContext);
      assert.equal(result.details.state, 'running'); assert.equal(result.usage, undefined); assert.equal(maximum, 0);
      await fs.writeFile(join(getAgentDir(), 'background-smoke.json'), JSON.stringify({ id: result.details.supervisorId, writer, dynamic, multiple }), { mode: 0o600 });
      ctx.ui.notify('BACKGROUND_STARTED', 'info');
    },
  });
  pi.registerCommand('workflow-background-assert', {
    description: 'Test fixture: inspect completed detached run from another Pi process',
    async handler(_args, ctx) {
      const { id, writer, dynamic, multiple } = JSON.parse(await fs.readFile(join(getAgentDir(), 'background-smoke.json'), 'utf8'));
      const jobs = await listJobs(join(getAgentDir(), 'workflows', 'supervisors'), ctx.cwd);
      assert.equal(jobs.length, 1); assert.equal(jobs[0]!.control.id, id);
      const state = await readState(jobs[0]!);
      assert.equal(state.stage, 'completed'); assert.equal(state.result.details.budget.launched, dynamic || multiple ? 3 : 2);
      assert.equal(state.result.details.budget.observedTokens, dynamic || multiple ? 45 : 30);
      if (dynamic) assert.equal(state.result.details.planVersion, 2);
      const result = await backgroundResult.execute('inspect-background', { id }, undefined, undefined, ctx);
      if (writer) {
        assert.equal(result.details.verification.status, 'passed');
        assert.equal(result.details.patch.state, 'ready_for_manual_integration');
        assert.match(await fs.readFile(result.details.patch.path, 'utf8'), /\+new/);
        assert.equal(await fs.readFile(join(ctx.cwd, 'file.txt'), 'utf8'), 'old\n');
        if (multiple) {
          assert.equal(await fs.readFile(join(ctx.cwd, 'other.txt'), 'utf8'), 'old\n');
          const diff = await fs.readFile(result.details.patch.path, 'utf8'); assert.match(diff, /a\/other.txt/);
          assert.equal(new Set(state.records.filter(r => r.mode === 'write').map(r => r.workspace)).size, 2);
        }
      } else assert.match(result.content[0].text, /BACKGROUND_RESULT/);
      assert.equal(result.usage, undefined);
      assert.equal(result.details.usageAccounting, 'stored_only'); assert.equal(maximum, 0);
      const restored = await loadHistory(join(getAgentDir(), 'workflows'), ctx.cwd);
      assert.deepEqual(restored.warnings, []); assert.equal(restored.runs.length, 1);
      assert.equal(restored.runs[0]!.length, dynamic ? 4 : multiple ? 3 : 2);
      ctx.ui.notify('BACKGROUND_REOPEN_PASSED', 'info');
    },
  });
  pi.registerCommand('workflow-verified-smoke', {
    description: 'Test fixture: full evidence/verification pipeline, real Docker, no model calls',
    async handler(_args, ctx) {
      const model = { provider: 'smoke', id: 'fake', reasoning: true, cost: { input: 0, output: 0 } };
      const result = await graph.execute('verified-smoke', {
        title: 'SMOKE_VERIFIED', defaultEffort: 'low', concurrency: 2,
        nodes: [
          { id: 'a', title: 'Explore A', task: 'Explore A', expectedResult: 'Findings', dependsOn: [] },
          { id: 'b', title: 'Explore B', task: 'Explore B', expectedResult: 'Findings', dependsOn: [] },
          { id: 'design', title: 'Design', task: 'Design findings', expectedResult: 'Typed design', dependsOn: ['a', 'b'], outputContract: { fields: [{ name: 'summary', type: 'string' }] } },
          { id: 'write', title: 'Writer', task: 'Update file.txt from the design.', expectedResult: 'JSON changes', dependsOn: ['design'], mode: 'write', writePaths: ['file.txt'] },
          { id: 'review', title: 'Independent reviewer', task: 'Review exact evidence.', expectedResult: 'Review JSON', dependsOn: ['write'], mode: 'review' },
        ],
        checks: [{ id: 'test', image: 'alpine:latest', argv: ['/bin/sh', '-c', 'test "$(cat file.txt)" = new && test "$(wc -c <file.txt)" -eq 4 && printf CHECK_OK'], timeoutSeconds: 10 }],
      }, undefined, undefined, { ...ctx, model, isProjectTrusted: () => true, modelRegistry: { getAvailable: () => [model], find: () => model } } as unknown as ExtensionToolContext);
      assert.equal(result.details.state, 'completed');
      assert.equal(result.details.verification.status, 'passed');
      assert.equal(result.details.budget.launched, 5);
      assert.equal(maximum, 2);
      assert.equal(await fs.readFile(join(ctx.cwd, 'file.txt'), 'utf8'), 'old\n');
      const manifest = await fs.readFile(result.details.evidence.manifestPath);
      assert.equal(digest(manifest), result.details.evidence.manifestSha256);
      assert.equal(JSON.parse(manifest.toString()).report.verification.status, 'passed');
      if (!process.env.PI_WORKFLOWS_SMOKE_RECOVERY) await fs.rm(result.details.evidence.directory, { recursive: true, force: true });
      ctx.ui.notify('VERIFICATION_SMOKE_PASSED', 'info');
    },
  });
  pi.registerCommand('workflow-writer-smoke', {
    description: 'Test fixture: scoped writer and separate patch review, zero provider calls',
    async handler(_args, ctx) {
      const model = { provider: 'smoke', id: 'fake', reasoning: true, cost: { input: 0, output: 0 } };
      const result = await graph.execute('writer-smoke', {
        title: 'SMOKE_WRITER', defaultEffort: 'low', concurrency: 1,
        nodes: [{ id: 'write', title: 'Writer', task: 'Propose an update to file.txt.', expectedResult: 'Approved JSON proposal.', dependsOn: [], mode: 'write', writePaths: ['file.txt'] }],
      }, undefined, undefined, { ...ctx, model, isProjectTrusted: () => true, modelRegistry: { getAvailable: () => [model], find: () => model } } as unknown as ExtensionToolContext);
      assert.equal(result.details.state, 'unverified');
      assert.equal(result.details.verification.status, 'unverified');
      assert.equal(result.details.patch.state, 'ready_for_manual_integration');
      assert.equal(result.details.budget.launched, 1);
      assert.equal(await fs.readFile(join(ctx.cwd, 'file.txt'), 'utf8'), 'old\n');
      const patch = result.details.patch.path;
      assert.match(await fs.readFile(patch, 'utf8'), /\+new/);
      assert.equal((await fs.stat(patch)).mode & 0o777, 0o600);
      assert.equal(dirname(patch), result.details.evidence.directory);
      if (!process.env.PI_WORKFLOWS_SMOKE_RECOVERY) await fs.rm(result.details.evidence.directory, { recursive: true, force: true });
      ctx.ui.notify('WRITER_SMOKE_PASSED', 'info');
    },
  });
  pi.registerCommand('workflow-recovery-assert', {
    description: 'Test fixture: restored artifacts after reload, no delegated calls',
    async handler(_args, ctx) {
      const saved = await loadHistory(join(getAgentDir(), 'workflows'), ctx.cwd);
      assert.deepEqual(saved.warnings, []);
      assert.equal(saved.runs.length, 1);
      const writer = saved.runs[0]!.find(record => record.nodeId === 'write')!;
      const verified = !!process.env.PI_WORKFLOWS_SMOKE_VERIFIED;
      assert.equal(saved.runs[0]!.length, verified ? 5 : 1);
      assert.equal(writer.status, verified ? 'completed' : 'unverified');
      assert.equal(writer.verification?.status, verified ? 'passed' : 'unverified');
      assert.match(writer.recovery!, /Confirmed saved run.*current/);
      assert.match(writer.result!, /changes/);
      assert.equal(maximum, 0); assert.equal(active, 0);
      assert.equal(await fs.readFile(join(ctx.cwd, 'file.txt'), 'utf8'), 'old\n');
      ctx.ui.notify('RECOVERY_SMOKE_PASSED', 'info');
    },
  });
  pi.registerCommand('workflow-smoke', {
    description: 'Test fixture: fake approved DAG, zero provider calls',
    async handler(_args, ctx) {
      const model = { provider: 'smoke', id: 'fake', reasoning: true, cost: { input: 0, output: 0 } };
      const result = await graph.execute('smoke', {
        title: 'SMOKE_PLAN', defaultEffort: 'low', concurrency: 2,
        nodes: [
          { id: 'a', title: 'A', task: 'Explore A', expectedResult: 'A findings', dependsOn: [] },
          { id: 'b', title: 'B', task: 'Explore B', expectedResult: 'B findings', dependsOn: [] },
          { id: 'merge', title: 'Merge', task: 'Merge findings', expectedResult: 'Final summary', dependsOn: ['a', 'b'], effort: 'medium' },
        ],
      }, undefined, undefined, { ...ctx, model, modelRegistry: { getAvailable: () => [model], find: () => model } } as unknown as ExtensionToolContext);
      assert.equal(result.details.state, 'completed');
      assert.equal(maximum, 2);
      assert.equal(result.usage.totalTokens, 45);
      assert.match(result.content[0].text, /FINAL_RESULT/);
      await fs.rm(result.details.evidence.directory, { recursive: true, force: true });
      ctx.ui.notify('WORKFLOW_SMOKE_PASSED', 'info');
    },
  });
}
