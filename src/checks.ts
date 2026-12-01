import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Type, type Static } from 'typebox';

export const ChecksSchema = Type.Array(Type.Object({
  id: Type.String({ pattern: '^[a-z][a-z0-9-]{0,31}$' }),
  image: Type.String({ minLength: 1, maxLength: 256 }),
  argv: Type.Array(Type.String({ minLength: 1, maxLength: 2_000 }), { minItems: 1, maxItems: 32 }),
  timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 120 })),
}, { additionalProperties: false }), { minItems: 1, maxItems: 8 });
export type CheckSpec = Static<typeof ChecksSchema>[number];
export type PinnedCheck = CheckSpec & { imageId: string };
export type CheckResult = { id: string; status: 'passed' | 'failed' | 'error' | 'cancelled'; imageId: string; argv: string[]; exitCode: number | null; output: Buffer; durationMs: number; container: string; cleanup: boolean; snapshotHash: string; error?: string };
const OUTPUT_LIMIT = 64 * 1024;

function command(args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('docker', args, { env, signal, timeout: 10_000, maxBuffer: 128 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => error ? reject(new Error(`Docker: ${(stderr || error.message).slice(0, 1_000)}`)) : resolve(stdout.trim()));
  });
}

/** No pulls, host shell, writable source mounts, host credentials, or unsafe native fallback. */
export class CheckRunner {
  readonly checks: PinnedCheck[];
  private env: NodeJS.ProcessEnv;
  private directory: string;
  constructor(checks: PinnedCheck[], env: NodeJS.ProcessEnv, directory: string) { this.checks = structuredClone(checks); this.env = env; this.directory = directory; }
  static async prepare(specs: CheckSpec[], signal: AbortSignal): Promise<CheckRunner> {
    signal.throwIfAborted();
    let host = process.env.DOCKER_CONTEXT ? undefined : process.env.DOCKER_HOST;
    if (!host) host = JSON.parse(await command(['context', 'inspect', '--format', '{{json .Endpoints.docker.Host}}'], process.env, signal));
    if (typeof host !== 'string' || !host.startsWith('unix:///') || /[\r\n\0]/.test(host)) throw new Error('Checks require a local Unix Docker endpoint.');
    const directory = await fs.mkdtemp(join(tmpdir(), 'pi-workflows-docker-'));
    const env = { PATH: process.env.PATH, HOME: directory, DOCKER_HOST: host, DOCKER_CONFIG: directory, LC_ALL: 'C' };
    try {
      const capabilities = JSON.parse(await command(['info', '--format', '{"os":{{json .OSType}},"memory":{{json .MemoryLimit}},"pids":{{json .PidsLimit}},"cpu":{{json .CPUCfsQuota}},"swap":{{json .SwapLimit}},"security":{{json .SecurityOptions}}}'], env, signal));
      if (capabilities.os !== 'linux' || !capabilities.memory || !capabilities.pids || !capabilities.cpu || !capabilities.swap || !capabilities.security?.some((item: string) => item.startsWith('name=seccomp'))) throw new Error('Checks require Linux Docker with memory/pids/CPU/swap limits and seccomp.');
      const checks: PinnedCheck[] = [];
      for (const spec of specs) {
        const images = JSON.parse(await command(['image', 'inspect', '--', spec.image], env, signal));
        const image = images[0];
        if (!/^sha256:[a-f0-9]{64}$/.test(image?.Id) || image.Os !== 'linux' || Object.keys(image.Config?.Volumes ?? {}).length) throw new Error('Check image must be local Linux, immutable and without declared volumes. No automatic pull.');
        checks.push({ ...structuredClone(spec), timeoutSeconds: spec.timeoutSeconds ?? 30, imageId: image.Id });
      }
      return new CheckRunner(checks, env, directory);
    } catch (error) { await fs.rm(directory, { recursive: true, force: true }); throw error; }
  }
  async run(snapshotRoot: string, snapshotHash: string, signal: AbortSignal, beforeCreate?: (name: string) => Promise<void>): Promise<CheckResult[]> {
    if (/[\r\n\0,]/.test(snapshotRoot)) throw new Error('Unsafe Docker mount path.');
    const results: CheckResult[] = [];
    for (const check of this.checks) {
      if (signal.aborted) break;
      const name = `piwf-${randomUUID()}`;
      const started = performance.now();
      const chunks: Buffer[] = [];
      let bytes = 0, failure: string | undefined;
      let exitCode: number | null = null;
      const args = ['create', '--rm', '--name', name, '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=32', '--memory=512m', '--memory-swap=512m', '--cpus=1', '--user=65534:65534', '--no-healthcheck', '--log-driver=none', '--workdir=/workspace', '--mount', `type=bind,source=${snapshotRoot},target=/workspace,readonly`, '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777', '--entrypoint', check.argv[0]!, check.imageId, ...check.argv.slice(1)];
      await beforeCreate?.(name);
      if (signal.aborted) break;
      // Finish creation before attaching: cancellation cannot race a still-pending run/create request.
      try { await command(args, this.env); }
      catch (error) {
        results.push({ id: check.id, status: signal.aborted ? 'cancelled' : 'error', imageId: check.imageId, argv: [...check.argv], exitCode: null, output: Buffer.alloc(0), durationMs: Math.round(performance.now() - started), container: name, cleanup: false, snapshotHash, error: String(error) });
        try { await command(['rm', '--force', name], this.env); } catch { /* Creation outcome is uncertain; report it, never pass. */ }
        break;
      }
      if (signal.aborted) {
        let cleanup = true;
        try { await command(['rm', '--force', name], this.env); } catch { cleanup = false; }
        results.push({ id: check.id, status: 'cancelled', imageId: check.imageId, argv: [...check.argv], exitCode: null, output: Buffer.alloc(0), durationMs: Math.round(performance.now() - started), container: name, cleanup, snapshotHash, error: 'Cancelled before container start.' });
        break;
      }
      const child = spawn('docker', ['start', '--attach', name], { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
      let ended = false;
      const closed = new Promise<void>(resolve => child.once('close', code => { ended = true; exitCode = code; resolve(); }));
      let removal: Promise<void> | undefined;
      const remove = () => removal ??= command(['rm', '--force', name], this.env).then(() => {}, async () => {
        // An already-auto-removed container is fine only if the pinned daemon is reachable.
        const remaining = await command(['ps', '-aq', '--filter', `name=^/${name}$`], this.env);
        if (remaining) throw new Error(`Container cleanup failed: ${name}`);
      });
      let force: ReturnType<typeof setTimeout> | undefined;
      const stop = () => { void remove().catch(error => { failure = String(error); }).finally(() => {
        if (ended) return;
        child.kill('SIGTERM');
        force ??= setTimeout(() => child.kill('SIGKILL'), 1_000);
        force.unref();
      }); };
      const aborted = () => { failure = 'Check cancelled.'; stop(); };
      const timer = setTimeout(() => { failure = 'Check deadline exceeded.'; stop(); }, (check.timeoutSeconds ?? 30) * 1_000);
      child.once('error', error => { failure = error.message; });
      const data = (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= OUTPUT_LIMIT) chunks.push(chunk);
        else if (!failure) { failure = 'Check output exceeded 64 KiB; not a passing check.'; stop(); }
      };
      child.stdout.on('data', data); child.stderr.on('data', data);
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) aborted();
      let cleanup = true;
      try { await closed; }
      finally {
        clearTimeout(timer); clearTimeout(force); signal.removeEventListener('abort', aborted);
        try { await remove(); } catch (error) { cleanup = false; failure = String(error); }
      }
      results.push({ id: check.id, status: signal.aborted ? 'cancelled' : failure || !cleanup ? 'error' : exitCode === 0 ? 'passed' : 'failed', imageId: check.imageId, argv: [...check.argv], exitCode, output: Buffer.concat(chunks), durationMs: Math.round(performance.now() - started), container: name, cleanup, snapshotHash, error: failure });
      if (signal.aborted) break;
    }
    return results;
  }
  async dispose(): Promise<void> { await fs.rm(this.directory, { recursive: true, force: true }); }
}
