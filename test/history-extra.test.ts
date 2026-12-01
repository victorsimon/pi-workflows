import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { RunHistory, loadHistory } from '../src/history.ts';
import { EvidenceStore, digest } from '../src/evidence.ts';
import { atomicJSON } from '../src/storage.ts';
import { parsePlan } from '../src/plan.ts';

const gitEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { env: gitEnv });
for (const scenario of ['dirty', 'runtime', 'missing-manifest', 'missing-journal', 'null-seal', 'bad-checkpoint']) test(`recovery invalidation: ${scenario}`, async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'pi-history-invalid-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'project'); await fs.mkdir(cwd);
  await fs.writeFile(join(cwd, 'file.txt'), 'old');
  git('-c', 'init.templateDir=', 'init', '-q', cwd);
  git('-C', cwd, 'add', 'file.txt');
  git('-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Base');
  const plan = parsePlan({ title: 'Synthetic history fixture', provider: 'test', model: 'test', defaultEffort: 'off', concurrency: 1, nodes: [{ id: 'read', title: 'Reader', task: 'Read.', expectedResult: 'Text.', dependsOn: [] }] });
  const historyRoot = join(root, 'history');
  const history = await RunHistory.start(historyRoot, cwd, 'test', { plan });
  const store = await EvidenceStore.create(1024, history.directory);
  const artifact = await store.save('node-read-result', 'result', 'saved');
  const report = { nodes: [{ id: 'w1/read', nodeId: 'read', status: 'completed' as const, provider: 'test', model: 'test', startedAt: Date.now(), finishedAt: Date.now(), activity: 'Fixture', contractValidated: true, resultRef: artifact.ref }], verification: { status: 'passed' as const, reason: 'Synthetic verdict for freshness tests only.', scope: 'Not an actual functional verification.' } };
  history.event('read', { type: 'configured' });
  await history.checkpoint({ stage: 'reader-accepted', report, artifacts: store.catalog() });
  if (scenario === 'bad-checkpoint') {
    await fs.writeFile(join(history.directory, 'checkpoint.json'), '{');
  } else {
    await history.commit(await store.finish(report));
    if (scenario === 'dirty') await fs.writeFile(join(cwd, 'file.txt'), 'changed');
    if (scenario === 'runtime') {
      const identityPath = join(history.directory, 'identity.json');
      const identity = JSON.parse(await fs.readFile(identityPath, 'utf8')); identity.runtime = '0'.repeat(64);
      await atomicJSON(identityPath, identity);
      const sealPath = join(history.directory, 'commit.json');
      const seal = JSON.parse(await fs.readFile(sealPath, 'utf8')); seal.identitySha256 = digest(await fs.readFile(identityPath));
      await atomicJSON(sealPath, seal);
    }
    if (scenario === 'missing-manifest') await fs.rm(join(history.directory, 'manifest.json'));
    if (scenario === 'missing-journal') await fs.rm(join(history.directory, 'journal.jsonl'));
    if (scenario === 'null-seal') await atomicJSON(join(history.directory, 'commit.json'), null);
  }
  const loaded = await loadHistory(historyRoot, cwd);
  if (scenario === 'dirty' || scenario === 'runtime') {
    assert.deepEqual(loaded.warnings, []);
    const record = loaded.runs[0]![0]!;
    assert.equal(record.status, 'stale'); assert.equal(record.verification?.status, 'unverified');
    assert.equal(record.result, 'saved');
  } else { assert.equal(loaded.runs.length, 0); assert.equal(loaded.warnings.length, 1); }
});
