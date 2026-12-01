import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const MAX_REPO_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 2_000;
type Entry = { path: string; mode: string; oid: string; size: number };
type WorktreeFile = { bytes: Buffer; mode: string; oid: string };
function snapshotOf(base: string, files: ReadonlyMap<string, WorktreeFile>) {
  const entries = [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([path, file]) => ({ path, mode: file.mode, sha256: createHash('sha256').update(file.bytes).digest('hex'), bytes: file.bytes.length }));
  const body = { base, files: entries };
  return { ...body, hash: createHash('sha256').update(JSON.stringify(body)).digest('hex') };
}
export type Repository = { root: string; base: string; format: 'sha1' | 'sha256'; entries: Entry[] };
const blocked = /^(?:agents\.md|claude\.md|skill\.md|package(?:-lock)?\.json|npm-shrinkwrap\.json|pyproject\.toml|cargo\.(?:toml|lock)|gemfile(?:\.lock)?|makefile|dockerfile|compose\.ya?ml|.*\.lock)$/i;

export function validateWritePaths(paths: readonly string[]): void {
  if (!paths.length || paths.length > 8 || new Set(paths.map(path => path.toLowerCase())).size !== paths.length) throw new Error('Writer needs 1–8 distinct exact paths.');
  for (const path of paths) {
    relativePath(path);
    if (paths.some(other => other !== path && (other.toLowerCase().startsWith(path.toLowerCase() + '/') || path.toLowerCase().startsWith(other.toLowerCase() + '/')))) throw new Error('Conflicting writer paths: file/directory overlap.');
    if (path.split('/').some(part => part.startsWith('.') || blocked.test(part)) || /(?:^|\/)(?:node_modules|vendor|dist|build)(?:\/|$)/i.test(path)) throw new Error(`Protected writer path: ${path}`);
  }
  const prefixes = new Map<string, string>();
  for (const path of paths) {
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/');
      if (prefixes.has(prefix.toLowerCase()) && prefixes.get(prefix.toLowerCase()) !== prefix) throw new Error('Case-aliased writer areas.');
      prefixes.set(prefix.toLowerCase(), prefix);
    }
  }
}
function relativePath(path: string): void {
  if (typeof path !== 'string' || path.length > 256 || !/^[A-Za-z0-9_.\/-]+$/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) throw new Error('Unsafe relative path; no traversal, aliases, globs or non-ASCII names.');
}
// shortcut: no hostile same-UID race containment; require OS isolation before allowing direct delegated writes.
async function filePath(root: string, relative: string, create = false): Promise<string> {
  relativePath(relative);
  const parts = relative.split('/');
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]!);
    let stat;
    try { stat = await fs.lstat(current); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (create && i < parts.length - 1) { await fs.mkdir(current, { mode: 0o700 }); stat = await fs.lstat(current); }
      else continue;
    }
    if (stat.isSymbolicLink() || (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) throw new Error(`Unsafe link or file type: ${relative}`);
    if (!(await fs.readdir(dirname(current))).includes(parts[i]!)) throw new Error('Case-aliased path is not allowed.');
  }
  return current;
}
function git(root: string, args: string[], signal?: AbortSignal, input?: Buffer | string, maxBuffer = MAX_REPO_BYTES + 1024 * 1024): Promise<Buffer> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' });
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null', '-c', 'protocol.allow=never', '-C', root, ...args], { env, signal, timeout: 10_000, maxBuffer, encoding: 'buffer' }, (error, stdout, stderr) => {
      if (error) reject(new Error(`Git operation failed: ${stderr.toString('utf8').slice(0, 1_000) || error.message}`));
      else resolve(stdout);
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}
export async function repositoryBranch(root: string): Promise<string> {
  return (await git(root, ['symbolic-ref', '--short', 'HEAD'])).toString('utf8').trim();
}

/** Read-only campaign proof; never fetches missing objects or changes refs. */
export async function campaignCommitEvidence(root: string, base: string, head: string, merge: string, accepted: string) {
  if (![base, head, merge, accepted].every(sha => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha))) throw new Error('Invalid campaign commit.');
  await git(root, ['merge-base', '--is-ancestor', base, head]);
  await git(root, ['merge-base', '--is-ancestor', base, merge]);
  await git(root, ['merge-base', '--is-ancestor', merge, accepted]);
  const tree = async (sha: string) => (await git(root, ['rev-parse', `${sha}^{tree}`])).toString('ascii').trim();
  if (await tree(head) !== await tree(merge)) throw new Error('Merge tree differs from the reviewed PR head.');
  const rows = (await git(root, ['ls-tree', '-rlz', '--full-tree', head], undefined, undefined, 4 * 1024 * 1024)).toString('utf8').split('\0').filter(Boolean);
  if (rows.length > MAX_FILES) throw new Error('Campaign snapshot exceeds the supported file limit.');
  const files = new Map<string, WorktreeFile>();
  let total = 0;
  for (const row of rows) {
    const match = /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\s+(\d+)\t(.+)$/.exec(row);
    if (!match) throw new Error('Campaign snapshot requires regular files.');
    const [, mode, oid, size, path] = match;
    relativePath(path!);
    if (Number(size) > 4 * 1024 * 1024 || (total += Number(size)) > MAX_REPO_BYTES) throw new Error('Campaign snapshot exceeds its byte limit.');
    const bytes = await git(root, ['cat-file', 'blob', oid!], undefined, undefined, Number(size) + 1);
    if (bytes.length !== Number(size)) throw new Error('Campaign blob size differs from its tree.');
    files.set(path!, { mode: mode!, oid: oid!, bytes });
  }
  const paths = async (from: string, to: string) => (await git(root, ['diff', '--no-renames', '--name-only', '-z', '--no-ext-diff', '--no-textconv', from, to, '--'])).toString('utf8').split('\0').filter(Boolean);
  return { snapshotHash: snapshotOf(base, files).hash, changedPaths: await paths(base, accepted), acceptancePaths: await paths(merge, accepted) };
}

const blobHash = (format: Repository['format'], bytes: Buffer) => createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

export async function inspectRepository(cwd: string, signal?: AbortSignal): Promise<Repository> {
  signal?.throwIfAborted();
  const root = await fs.realpath((await git(cwd, ['rev-parse', '--show-toplevel'], signal)).toString('utf8').trim());
  const config = (await git(root, ['config', '--includes', '--null', '--list'], signal)).toString('utf8');
  if (/(?:^|\0)(?:extensions\.partialclone|remote\.[^\0\n]+\.promisor)\n/i.test(config)) throw new Error('Partial/promisor repositories are not supported by writer snapshots.');
  const base = (await git(root, ['rev-parse', '--verify', 'HEAD'], signal)).toString('ascii').trim();
  const format = (await git(root, ['rev-parse', '--show-object-format'], signal)).toString('ascii').trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base) || (format !== 'sha1' && format !== 'sha256')) throw new Error('Unsupported repository identity.');
  if ((await git(root, ['diff', '--cached', '--raw', '-z', '--no-ext-diff', '--no-textconv', base, '--'], signal)).length || (await git(root, ['ls-files', '--others', '--exclude-standard', '-z'], signal)).length) throw new Error('Writer requires a clean committed repository; staged/untracked files exist.');
  const rows = (await git(root, ['ls-tree', '-rlz', '--full-tree', base], signal, undefined, 4 * 1024 * 1024)).toString('utf8').split('\0').filter(Boolean);
  if (rows.length > MAX_FILES) throw new Error('Writer snapshot exceeds 2000 tracked files.');
  let bytes = 0;
  const entries: Entry[] = [];
  const aliases = new Set<string>();
  for (const row of rows) {
    signal?.throwIfAborted();
    const match = /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\s+(\d+)\t(.+)$/.exec(row);
    // shortcut: reject symlink/submodule and filtered/CRLF snapshots; add safe support only when needed.
    if (!match) throw new Error('Writer snapshots support regular tracked files only, no symlinks/submodules.');
    const entry = { mode: match[1]!, oid: match[2]!, size: Number(match[3]), path: match[4]! };
    relativePath(entry.path);
    if (aliases.has(entry.path.toLowerCase())) throw new Error('Case-aliased repository paths.');
    aliases.add(entry.path.toLowerCase());
    bytes += entry.size;
    if (entry.size > 4 * 1024 * 1024 || bytes > MAX_REPO_BYTES) throw new Error('Writer snapshot exceeds file/repository byte limit.');
    const file = await filePath(root, entry.path);
    const stat = await fs.lstat(file);
    if (stat.size !== entry.size || (stat.mode & 0o111 ? '100755' : '100644') !== entry.mode || blobHash(format, await fs.readFile(file)) !== entry.oid) throw new Error('Writer requires an unchanged canonical HEAD snapshot (including files hidden by index flags).');
    entries.push(entry);
  }
  return { root, base, format, entries };
}

export async function validateWriteScope(repository: Repository, paths: readonly string[], signal?: AbortSignal): Promise<void> {
  validateWritePaths(paths);
  if ((await git(repository.root, ['rev-parse', '--verify', 'HEAD'], signal)).toString('ascii').trim() !== repository.base) throw new Error('Source HEAD changed since approval.');
  for (const path of paths) {
    signal?.throwIfAborted();
    if (repository.entries.some(entry => entry.path.toLowerCase() === path.toLowerCase() && entry.path !== path)) throw new Error('Writer path aliases an existing tracked path.');
    const file = await filePath(repository.root, path);
    let bytes;
    try {
      if ((await fs.lstat(file)).size > 4 * 1024 * 1024) throw new Error('Writer destination is oversized.');
      bytes = await fs.readFile(file);
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    const entry = repository.entries.find(entry => entry.path === path);
    if (!entry) throw new Error('Writer destination already exists outside the approved HEAD snapshot.');
    if (blobHash(repository.format, bytes) !== entry.oid || ((await fs.lstat(file)).mode & 0o111 ? '100755' : '100644') !== entry.mode) throw new Error('Source destination changed since approval.');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u.test(text)) throw new Error('Writer destination is not reviewable plain text.');
  }
}

export async function publishReviewedPatch(bytes: Buffer, signal: AbortSignal, publish: (path: string) => void, write: typeof fs.writeFile = fs.writeFile): Promise<void> {
  signal.throwIfAborted();
  const directory = await fs.mkdtemp(join(tmpdir(), 'pi-workflows-patch-'));
  try {
    signal.throwIfAborted();
    const path = join(directory, 'changes.patch');
    await write(path, bytes, { mode: 0o600 });
    signal.throwIfAborted();
    // Commit publication synchronously with the final cancellation check.
    publish(path);
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export class WriteWorkspace {
  private gitFile = Buffer.alloc(0);
  readonly repository: Repository;
  readonly directory: string;
  readonly root: string;
  private constructor(repository: Repository, directory: string, root: string) {
    this.repository = repository;
    this.directory = directory;
    this.root = root;
  }
  static async create(repository: Repository, signal?: AbortSignal, beforeCreate?: (root: string) => Promise<void>): Promise<WriteWorkspace> {
    const current = await inspectRepository(repository.root, signal);
    if (current.base !== repository.base) throw new Error('Repository changed since approval.');
    const directory = await fs.mkdtemp(join(tmpdir(), 'pi-workflows-write-'));
    const root = join(directory, 'tree');
    const workspace = new WriteWorkspace(repository, directory, root);
    let added = false;
    try {
      await beforeCreate?.(root);
      signal?.throwIfAborted();
      await git(repository.root, ['worktree', 'add', '--detach', '--no-checkout', root, repository.base], signal);
      added = true;
      workspace.gitFile = await fs.readFile(join(root, '.git'));
      await git(root, ['read-tree', repository.base], signal);
      // Read raw objects, never checkout/smudge filters or repository hooks.
      const data = repository.entries.length ? await git(repository.root, ['cat-file', '--batch'], signal, repository.entries.map(entry => entry.oid).join('\n') + '\n') : Buffer.alloc(0);
      let offset = 0;
      for (const entry of repository.entries) {
        signal?.throwIfAborted();
        const end = data.indexOf(10, offset);
        if (end < 0 || data.subarray(offset, end).toString('ascii') !== `${entry.oid} blob ${entry.size}`) throw new Error('Invalid Git blob response.');
        const content = data.subarray(end + 1, end + 1 + entry.size);
        offset = end + 1 + entry.size;
        if (data[offset++] !== 10 || blobHash(repository.format, content) !== entry.oid) throw new Error('Incomplete Git snapshot.');
        const target = await filePath(root, entry.path, true);
        await fs.writeFile(target, content, { flag: 'wx', mode: entry.mode === '100755' ? 0o755 : 0o644 });
      }
      return workspace;
    } catch (error) {
      if (added) await workspace.dispose(); else await fs.rm(directory, { recursive: true, force: true });
      throw error;
    }
  }
  async apply(text: string, paths: readonly string[], signal?: AbortSignal): Promise<void> {
    await validateWriteScope(this.repository, paths, signal);
    await this.audit(paths, signal);
    const proposal = JSON.parse(text) as { changes?: { path: string; content: string }[] };
    if (!proposal || Object.keys(proposal).join(',') !== 'changes' || !Array.isArray(proposal.changes) || !proposal.changes.length || proposal.changes.length > paths.length) throw new Error('Writer must return only {"changes":[{"path","content"}]}.');
    const seen = new Set<string>();
    for (const change of proposal.changes) {
      if (!change || Object.keys(change).sort().join(',') !== 'content,path' || !paths.includes(change.path) || seen.has(change.path)) throw new Error('Writer changes exceed approved exact paths.');
      seen.add(change.path);
      if (typeof change.content !== 'string' || !change.content.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u.test(change.content)) throw new Error('Writer content must be plain UTF-8 text without hidden controls.');
      await filePath(this.root, change.path);
    }
    for (const change of proposal.changes) {
      signal?.throwIfAborted();
      const target = await filePath(this.root, change.path, true);
      const mode = this.repository.entries.find(entry => entry.path === change.path)?.mode === '100755' ? 0o755 : 0o644;
      const temporary = join(dirname(target), `.workflow-${randomUUID()}.tmp`);
      const handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
      try { await handle.writeFile(change.content, 'utf8'); await handle.sync(); }
      finally { await handle.close(); }
      try { await filePath(this.root, change.path); await fs.rename(temporary, target); }
      finally { await fs.rm(temporary, { force: true }); }
    }
    await this.audit(paths, signal);
  }
  /** Integrate validated disjoint text changes, never a model-supplied patch or Git merge driver. */
  async integrate(source: WriteWorkspace, paths: readonly string[], priorPaths: readonly string[], expectedSnapshotHash: string, signal?: AbortSignal, expectedBeforeHash?: string): Promise<{ beforeHash: string; afterHash: string }> {
    if (JSON.stringify(source.repository) !== JSON.stringify(this.repository)) throw new Error('Integration requires the exact same approved repository/base.');
    const allPaths = [...priorPaths, ...paths];
    validateWritePaths(allPaths);
    const incoming = await source.audit(paths, signal);
    if (snapshotOf(source.repository.base, incoming).hash !== expectedSnapshotHash) throw new Error('Writer snapshot changed after individual checks; integration refused.');
    const current = await this.audit(priorPaths, signal);
    const changes: { path: string; content: string }[] = [];
    for (const path of paths) {
      const original = this.repository.entries.find(entry => entry.path === path);
      const present = current.get(path);
      if (present?.oid !== original?.oid || present?.mode !== original?.mode) throw new Error(`Integration conflict: original preimage changed at ${path}.`);
      const next = incoming.get(path);
      if (next && next.oid !== original?.oid) changes.push({ path, content: new TextDecoder('utf-8', { fatal: true }).decode(next.bytes) });
    }
    const before = snapshotOf(this.repository.base, current);
    if (expectedBeforeHash !== undefined && before.hash !== expectedBeforeHash) throw new Error('Integration snapshot changed since previous step.');
    if (changes.length) await this.apply(JSON.stringify({ changes }), allPaths, signal);
    const after = await this.snapshot(allPaths, signal);
    const expected = new Map(current);
    for (const path of paths) if (incoming.has(path)) expected.set(path, incoming.get(path)!);
    if (after.files.length !== expected.size || after.files.some(file => {
      const value = expected.get(file.path);
      return !value || file.sha256 !== createHash('sha256').update(value.bytes).digest('hex') || file.mode !== value.mode;
    })) throw new Error('Integrated snapshot does not match validated writer inputs.');
    return { beforeHash: before.hash, afterHash: after.hash };
  }
  private async audit(paths: readonly string[], signal?: AbortSignal): Promise<Map<string, WorktreeFile>> {
    const gitStat = await fs.lstat(join(this.root, '.git'));
    if (!gitStat.isFile() || gitStat.nlink !== 1 || !(await fs.readFile(join(this.root, '.git'))).equals(this.gitFile)) throw new Error('Worktree Git metadata changed.');
    const files = new Map<string, WorktreeFile>();
    let total = 0, visited = 0;
    const scan = async (relative = '') => {
      for (const name of await fs.readdir(join(this.root, relative))) {
        signal?.throwIfAborted();
        if (!relative && name === '.git') continue;
        if (++visited > 10_000) throw new Error('Worktree entry limit exceeded.');
        const path = relative ? `${relative}/${name}` : name;
        relativePath(path);
        const stat = await fs.lstat(join(this.root, path));
        if (stat.isSymbolicLink()) throw new Error('Symlink in writer worktree.');
        if (stat.isDirectory()) {
          if (![...this.repository.entries.map(entry => entry.path), ...paths].some(file => file.startsWith(path + '/'))) throw new Error(`Out-of-scope worktree directory: ${path}`);
          await scan(path); continue;
        }
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024 || (total += stat.size) > MAX_REPO_BYTES) throw new Error('Unsafe or oversized worktree file.');
        const bytes = await fs.readFile(join(this.root, path));
        files.set(path, { bytes, mode: stat.mode & 0o111 ? '100755' : '100644', oid: blobHash(this.repository.format, bytes) });
      }
    };
    await scan();
    const original = new Map(this.repository.entries.map(entry => [entry.path, entry]));
    for (const entry of this.repository.entries) if (!files.has(entry.path)) throw new Error('Deletion is not supported by the writer.');
    for (const [path, file] of files) {
      const base = original.get(path);
      if ((base && base.mode !== file.mode) || (!base && file.mode !== '100644')) throw new Error('Writer permission/executable-mode changes are not allowed.');
      if ((!base || base.oid !== file.oid || base.mode !== file.mode) && !paths.includes(path)) throw new Error(`Out-of-scope worktree change: ${path}`);
    }
    return files;
  }
  async patch(paths: readonly string[], maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
    await validateWriteScope(this.repository, paths, signal);
    const files = await this.audit(paths, signal);
    await git(this.root, ['read-tree', this.repository.base], signal);
    for (const path of paths) {
      const file = files.get(path);
      if (!file) continue;
      const oid = (await git(this.root, ['hash-object', '-w', '--no-filters', '--stdin'], signal, file.bytes)).toString('ascii').trim();
      if (oid !== file.oid) throw new Error('Git object changed while preparing patch.');
      await git(this.root, ['update-index', '--add', '--cacheinfo', `${file.mode},${oid},${path}`], signal);
    }
    const tree = (await git(this.root, ['write-tree'], signal)).toString('ascii').trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree)) throw new Error('Invalid proposed tree.');
    const patch = await git(this.root, ['diff', '--binary', '--no-color', '--no-ext-diff', '--no-textconv', this.repository.base, tree, '--'], signal, undefined, maxBytes + 1);
    if (patch.length > maxBytes) throw new Error('Patch exceeds the approved result byte limit.');
    await this.audit(paths, signal);
    return patch;
  }
  async snapshot(paths: readonly string[], signal?: AbortSignal, destination?: string): Promise<{ hash: string; base: string; files: { path: string; mode: string; sha256: string; bytes: number }[] }> {
    const files = await this.audit(paths, signal);
    const snapshot = snapshotOf(this.repository.base, files);
    if (destination) {
      await fs.mkdir(destination, { mode: 0o755 });
      const directories = new Set([destination]);
      for (const entry of snapshot.files) {
        signal?.throwIfAborted();
        const target = join(destination, entry.path);
        await fs.mkdir(dirname(target), { recursive: true, mode: 0o755 });
        for (let parent = dirname(target); parent !== destination; parent = dirname(parent)) directories.add(parent);
        const mode = entry.mode === '100755' ? 0o555 : 0o444;
        await fs.writeFile(target, files.get(entry.path)!.bytes, { flag: 'wx', mode });
        await fs.chmod(target, mode);
      }
      // The private parent stays 0700; bind-mounted input must be readable by the nonroot container, even with umask 077.
      for (const directory of directories) await fs.chmod(directory, 0o755);
    }
    return snapshot;
  }
  async dispose(): Promise<void> {
    // On cleanup failure preserve the private directory for inspection; never steal Git locks.
    try { await git(this.repository.root, ['worktree', 'remove', '--force', this.root]); }
    catch (error) { throw new Error(`Worktree cleanup failed; inspect ${this.root}: ${String(error)}`); }
    await fs.rm(this.directory, { recursive: true, force: true });
  }
}
