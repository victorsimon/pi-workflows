import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { RunHistory } from '../../src/history.ts';
import { EvidenceStore } from '../../src/evidence.ts';
import { parsePlan } from '../../src/plan.ts';
import type { RunRecord } from '../../src/dashboard.ts';

const [root, cwd, stage] = process.argv.slice(2) as [string, string, string];
const plan = parsePlan({ title: 'Crash fixture', provider: 'test', model: 'test-model', defaultEffort: 'off', concurrency: 1, nodes: [
  { id: 'read', title: 'Reader', task: 'Read.', expectedResult: 'Text.', dependsOn: [] },
  { id: 'write', title: 'Writer', task: 'Propose.', expectedResult: 'JSON.', dependsOn: ['read'], mode: 'write', writePaths: ['file.txt'] },
] });
const history = await RunHistory.start(root, cwd, 'fixture-session', { plan });
if (stage !== 'identity') {
  const store = await EvidenceStore.create(plan.limits!.maxResultBytesTotal!, history.directory);
  const nodes: RunRecord[] = plan.nodes.map(node => ({ id: `w1/${node.id}`, nodeId: node.id, mode: node.mode ?? 'read', status: 'pending', provider: plan.provider, model: plan.model, startedAt: Date.now(), activity: 'Fixture' }));
  await history.checkpoint({ stage: 'approved', report: { nodes }, artifacts: [] });
  history.event('read', { type: 'host-start' });
  const artifact = await store.save('node-read-result', 'result', 'confirmed read\n', 'txt', 'read');
  if (stage !== 'result') {
    Object.assign(nodes[0]!, { status: 'completed', contractValidated: true, resultRef: artifact.ref, finishedAt: Date.now() });
    await history.checkpoint({ stage: 'reader-accepted', report: { nodes }, artifacts: store.catalog() });
    if (stage === 'temporary') await fs.writeFile(join(history.directory, 'checkpoint.json.interrupted.tmp'), '{"forged":"pass"}', { mode: 0o600 });
    if (stage === 'manifest' || stage === 'commit') {
      Object.assign(nodes[1]!, { status: 'unverified', finishedAt: Date.now() });
      const sha = await store.finish({ state: 'unverified', executionState: 'completed', nodes, verification: { status: 'unverified', scope: 'Fixture has no checks/review.', reason: 'Not verified.' } });
      if (stage === 'commit') await history.commit(sha);
    }
  }
}
process.stdout.write(JSON.stringify({ directory: history.directory, id: history.identity.id }) + '\n');
// Parent kills the process here; no finally/extension cleanup is allowed to run.
setInterval(() => {}, 1000);
