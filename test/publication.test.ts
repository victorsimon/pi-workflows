import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PublicationGate, type PublicationProposal } from '../src/publication.ts';

const proposal: PublicationProposal = { runId: 'run-1234567890123-00000000-0000-0000-0000-000000000000', root: '/project', base: 'a'.repeat(40), paths: ['file.txt'], diffPath: '/private/diff.patch', diffSha256: 'b'.repeat(64), diffBytes: 1, snapshotHash: 'c'.repeat(64), evidenceRef: 'publication-evidence@' + 'd'.repeat(64), evidencePath: '/private/publication-evidence.json', verification: { status: 'passed', scope: 'Declared checks only.', reason: 'Fixture.' } };
const owner = { instance: 'instance', session: 'session', client: 'client', generation: 0 };

test('publication decision is durable, bound to exact offer, consumed once and cannot replay', async t => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'pi-publication-')); t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const gate = new PublicationGate(); const wait = gate.wait(proposal, owner, new AbortController().signal);
  const pending = structuredClone(gate.pending!);
  await assert.rejects(() => gate.decide(directory, { ...pending, accepted: true }), /uncommitted/);
  gate.ready = true;
  await assert.rejects(() => gate.decide(directory, { ...pending, binding: 'wrong', accepted: true }), /Stale/);
  await gate.decide(directory, { ...pending, accepted: true }); assert.equal(await wait, true);
  assert.equal(gate.consumed, true); assert.equal(gate.pending, undefined);
  assert.equal(JSON.parse(await fs.readFile(join(directory, 'publication-decision.json'), 'utf8')).challenge.proposal.diffSha256, proposal.diffSha256);
  await assert.rejects(() => gate.decide(directory, { ...pending, accepted: true }), /consumed/);
  assert.throws(() => gate.wait(proposal, owner, new AbortController().signal), /already used/);
});

test('adoption rotates nonce/binding; old or missing boolean decisions cannot authorize publication', async t => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'pi-publication-')); t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const gate = new PublicationGate(); const wait = gate.wait(proposal, owner, new AbortController().signal);
  const old = structuredClone(gate.pending!);
  gate.rotate({ ...owner, generation: 1, client: 'new' }); gate.ready = true;
  assert.notEqual(gate.pending!.id, old.id); assert.notEqual(gate.pending!.binding, old.binding);
  await assert.rejects(() => gate.decide(directory, { ...old, accepted: true }), /Stale/);
  await assert.rejects(() => gate.decide(directory, { ...gate.pending! } as any), /Stale/);
  await gate.decide(directory, { ...gate.pending!, accepted: false }); assert.equal(await wait, false);
});

test('adoption during receipt persistence cannot consume the old challenge', async t => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'pi-gate-race-')); t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const gate = new PublicationGate(); const wait = gate.wait(proposal, owner, new AbortController().signal);
  gate.ready = true;
  const first = gate.decide(directory, { ...gate.pending!, accepted: true });
  gate.rotate({ ...owner, generation: 1 }); gate.ready = true;
  await assert.rejects(() => first, /ownership changed/); assert.equal(gate.consumed, false);
  await gate.decide(directory, { ...gate.pending!, accepted: false }); assert.equal(await wait, false);
});

test('expiry during receipt persistence cannot resurrect an accepted response', async t => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'pi-gate-expiry-')); t.after(() => fs.rm(directory, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = new PublicationGate(); const wait = gate.wait(proposal, owner, new AbortController().signal, 100);
  const rejected = assert.rejects(() => wait, /expired/); gate.ready = true;
  const writing = gate.decide(directory, { ...gate.pending!, accepted: true });
  t.mock.timers.tick(100);
  await assert.rejects(() => writing, /expired|ownership changed/);
  await rejected; assert.equal(gate.consumed, false);
});

test('cancellation and expiry reject the wait instead of publishing or restarting work', async () => {
  const signal = new AbortController(); const gate = new PublicationGate();
  const wait = gate.wait(proposal, owner, signal.signal); signal.abort(new Error('cancelled'));
  await assert.rejects(() => wait, /cancelled/); assert.equal(gate.pending, undefined);
  const expired = new PublicationGate(); await assert.rejects(() => expired.wait(proposal, owner, new AbortController().signal, 5), /expired/);
});
