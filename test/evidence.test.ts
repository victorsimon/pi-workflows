import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { EvidenceStore, digest } from '../src/evidence.ts';

test('private artifacts and final manifest carry exact bytes and SHA-256 references', async t => {
  const store = await EvidenceStore.create(1024);
  t.after(() => fs.rm(store.directory, { recursive: true, force: true }));
  const artifact = await store.save('node-a-result', 'result', 'café\n', 'txt', 'a');
  store.log('a', { type: 'tool', tool: 'read' });
  const sha = await store.finish({ executionState: 'completed', verification: { status: 'not_requested', reason: 'Read only.', scope: 'No code change.' } });
  assert.equal((await fs.stat(store.directory)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(artifact.path)).mode & 0o777, 0o600);
  assert.equal(artifact.bytes, 6);
  assert.equal(artifact.ref, `node-a-result@${digest('café\n')}`);
  const bytes = await fs.readFile(store.manifestPath);
  assert.equal(digest(bytes), sha);
  const manifest = JSON.parse(bytes.toString());
  assert.equal(manifest.complete, true);
  assert.ok(manifest.artifacts.some((item: any) => item.kind === 'events'));
  await assert.rejects(() => store.save('late', 'result', 'x'), /Invalid/);
});

test('changed artifacts invalidate evidence and any provisional verification', async t => {
  const store = await EvidenceStore.create(1024);
  t.after(() => fs.rm(store.directory, { recursive: true, force: true }));
  const artifact = await store.save('result', 'result', 'old');
  await fs.writeFile(artifact.path, 'new');
  await assert.rejects(() => store.verify(), /Evidence changed/);
  const verification = { status: 'passed' as const, reason: 'Provisional', scope: 'Declared checks' };
  await assert.rejects(() => store.finish({ verification }), /Evidence incomplete/);
  const manifest = JSON.parse(await fs.readFile(store.manifestPath, 'utf8'));
  assert.equal(manifest.complete, false);
  assert.equal(manifest.report.verification.status, 'failed');
});

test('event count and event size are bounded, quotas and artifact IDs fail closed', async t => {
  const store = await EvidenceStore.create(1);
  t.after(() => fs.rm(store.directory, { recursive: true, force: true }));
  for (let n = 0; n < 300; n++) store.log('a', { payload: 'x'.repeat(9000) });
  await assert.rejects(() => store.save('../escape', 'result', 'x'), /Invalid/);
  await assert.rejects(() => store.save('too-large', 'result', Buffer.alloc(9 * 1024 * 1024)), /retention/);
  await store.finish({ executionState: 'failed' });
  const manifest = JSON.parse(await fs.readFile(store.manifestPath, 'utf8'));
  const log = JSON.parse(await fs.readFile(manifest.artifacts[0].path, 'utf8'));
  assert.equal(log.events.length, 256);
  assert.equal(log.dropped, 44);
  assert.equal(log.events[0].event.truncated, true);
});
