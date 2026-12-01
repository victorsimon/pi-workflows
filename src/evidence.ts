import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Verification } from './contracts.ts';
import { atomicBytes, privateDirectory, privateBytes } from './storage.ts';

export type Artifact = { id: string; kind: string; path: string; bytes: number; sha256: string; ref: string; nodeId?: string };
export const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const MANIFEST_RESERVE = 1024 * 1024;

/** Immutable artifacts; RunHistory commits their catalog separately after cleanup. */
export class EvidenceStore {
  readonly directory: string;
  readonly manifestPath: string;
  private maxBytes: number;
  private bytes = 0;
  private artifacts: Artifact[] = [];
  private persisted = new Set<string>();
  private logs = new Map<string, { events: unknown[]; dropped: number }>();
  private sealed = false;
  private constructor(directory: string, resultBudget: number) {
    this.directory = directory;
    this.manifestPath = join(directory, 'manifest.json');
    this.maxBytes = 2 * resultBudget + 8 * 1024 * 1024;
  }
  static async create(resultBudget: number, directory?: string): Promise<EvidenceStore> {
    if (directory) await privateDirectory(directory);
    return new EvidenceStore(directory ?? await fs.mkdtemp(join(tmpdir(), 'pi-workflows-evidence-')), resultBudget);
  }
  catalog(): Artifact[] { return structuredClone(this.artifacts.filter(artifact => this.persisted.has(artifact.id))); }
  refs(): string[] { return this.catalog().map(artifact => artifact.ref); }
  log(nodeId: string, event: unknown): void {
    if (this.sealed) return;
    const log = this.logs.get(nodeId) ?? { events: [], dropped: 0 };
    const serialized = JSON.stringify(event) ?? 'null';
    if (log.events.length < 256) log.events.push({ at: Date.now(), event: Buffer.byteLength(serialized) <= 8_192 ? JSON.parse(serialized) : { truncated: true, reason: 'Event exceeds 8 KiB.' } }); else log.dropped++;
    this.logs.set(nodeId, log);
  }
  async save(id: string, kind: string, data: string | Buffer, extension: 'txt' | 'json' | 'patch' = 'txt', nodeId?: string): Promise<Artifact> {
    if (this.sealed || ['identity', 'checkpoint', 'commit', 'manifest', 'journal'].includes(id) || !/^[a-z0-9-]{1,64}$/.test(id) || this.artifacts.some(artifact => artifact.id === id)) throw new Error('Invalid/duplicate evidence artifact.');
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    if (this.bytes + bytes.length > this.maxBytes - MANIFEST_RESERVE || this.artifacts.length >= 128) throw new Error('Evidence retention limit exceeded; verification cannot be complete.');
    // Reserve before awaiting disk: parallel nodes cannot overrun the evidence quota.
    this.bytes += bytes.length;
    const path = join(this.directory, `${id}.${extension}`);
    const artifact = { id, kind, path, bytes: bytes.length, sha256: digest(bytes), ref: `${id}@${digest(bytes)}`, nodeId };
    this.artifacts.push(artifact);
    try { await fs.lstat(path); throw new Error('Evidence destination already exists.'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await atomicBytes(path, bytes, this.maxBytes);
    this.persisted.add(id);
    return artifact;
  }
  async verify(): Promise<void> {
    for (const artifact of this.artifacts) {
      const stat = await fs.lstat(artifact.path);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== artifact.bytes || digest(await privateBytes(artifact.path, artifact.bytes)) !== artifact.sha256) throw new Error(`Evidence changed: ${artifact.id}.`);
    }
  }
  async finish(report: { verification?: Verification; [key: string]: unknown }): Promise<string> {
    if (this.sealed) throw new Error('Evidence already finalized.');
    const errors: string[] = [];
    for (const [nodeId, log] of this.logs) {
      try { await this.save(`node-${nodeId}-events`, 'events', JSON.stringify(log, null, 2), 'json', nodeId); }
      catch (error) { errors.push(String(error)); }
    }
    try { await this.verify(); } catch (error) { errors.push(String(error)); }
    this.sealed = true;
    if (errors.length) {
      report.state = 'failed';
      if (report.verification) { report.verification.status = 'failed'; report.verification.reason = 'Evidence integrity/retention failed.'; }
    }
    const text = JSON.stringify({ version: 1, complete: errors.length === 0, evidenceErrors: errors, report, artifacts: this.artifacts }, null, 2);
    if (Buffer.byteLength(text) > MANIFEST_RESERVE) throw new Error('Evidence manifest exceeds its reserved space.');
    await atomicBytes(this.manifestPath, text);
    if (errors.length) throw new Error(`Evidence incomplete: ${this.manifestPath}`);
    return digest(text);
  }
}
