import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { digest } from './evidence.ts';
import { atomicJSON } from './storage.ts';
import type { Verification } from './contracts.ts';

export type PublicationProposal = { runId: string; diffPath: string; diffSha256: string; diffBytes: number; snapshotHash: string; root: string; base: string; paths: string[]; evidenceRef: string; evidencePath: string; verification: Verification };
export type PublicationOwner = { instance: string; session: string; client: string; generation: number };
export type PublicationChallenge<T = PublicationProposal> = { id: string; binding: string; generation: number; proposal: T };

/** One gate per decision; instances never share consumption state or receipt files. */
export class PublicationGate<T = PublicationProposal> {
  pending?: PublicationChallenge<T>;
  private receipt: string;
  constructor(receipt = 'publication-decision.json') {
    if (!/^[a-z0-9-]+\.json$/.test(receipt)) throw new Error('Invalid approval receipt.');
    this.receipt = receipt;
  }
  ready = false;
  consumed = false;
  private complete?: (accepted: boolean) => void;
  private fail?: (error: unknown) => void;
  private signal?: AbortSignal;
  private used = false;
  wait(proposal: T, owner: PublicationOwner, signal: AbortSignal, timeoutMs = 120000): Promise<boolean> {
    signal.throwIfAborted();
    if (this.used) throw new Error('Publication request already used; never replay it.');
    this.used = true; this.signal = signal;
    this.pending = { id: '', binding: '', generation: owner.generation, proposal: structuredClone(proposal) };
    this.rotate(owner);
    return new Promise((resolve, reject) => {
      const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', aborted); this.pending = undefined; this.ready = false; };
      this.complete = accepted => { finish(); resolve(accepted); };
      this.fail = error => { finish(); reject(error); };
      const aborted = () => this.fail?.(signal.reason ?? new Error('Publication cancelled.'));
      const timer = setTimeout(() => this.fail?.(new Error('Remote approval expired; no action authorized.')), timeoutMs);
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) aborted();
    });
  }
  rotate(owner: PublicationOwner): void {
    if (!this.pending || this.consumed) return;
    const proposal = this.pending.proposal;
    this.pending = { id: randomUUID(), generation: owner.generation, binding: digest(JSON.stringify({ proposal, ...owner })), proposal };
    this.ready = false;
  }
  async decide(directory: string, reply: { id: string; binding: string; generation: number; accepted: boolean }): Promise<void> {
    this.signal?.throwIfAborted();
    const pending = this.pending;
    if (!reply || !this.ready || !pending || this.consumed || reply.id !== pending.id || reply.binding !== pending.binding || reply.generation !== pending.generation || typeof reply.accepted !== 'boolean') throw new Error('Stale, consumed or uncommitted publication challenge; review again.');
    await atomicJSON(join(directory, this.receipt), { version: 1, challenge: pending, accepted: reply.accepted });
    this.signal?.throwIfAborted();
    if (this.pending !== pending || !this.ready || this.consumed) throw new Error('Approval expired or ownership changed during persistence; no action authorized.');
    this.consumed = true;
    this.complete!(reply.accepted);
  }
}
