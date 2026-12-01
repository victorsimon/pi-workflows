import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inspectRepository, validateWritePaths, validateWriteScope, WriteWorkspace, publishReviewedPatch } from '../src/workspace.ts';

async function fixture(t: TestContext, files: Record<string, string> = { 'file.txt': 'old\n', 'other.txt': 'untouched\n' }) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'pi-workflow-repo-'));
  const root = join(directory, 'repo'); await fs.mkdir(root);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'user.name=Workflow Test', '-c', 'user.email=workflow@example.invalid', '-C', root, ...args], { env, encoding: 'utf8' }).trim();
  git('init', '-q');
  for (const [path, text] of Object.entries(files)) { await fs.mkdir(dirname(join(root, path)), { recursive: true }); await fs.writeFile(join(root, path), text); }
  git('add', '--all'); git('commit', '-qm', 'base');
  const workspaces: WriteWorkspace[] = [];
  t.after(async () => {
    try {
      for (const workspace of workspaces) {
        if (await fs.stat(workspace.directory).then(() => true, () => false)) await workspace.dispose();
      }
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
  });
  return {
    root, directory, git,
    async create() { const workspace = await WriteWorkspace.create(await inspectRepository(root)); workspaces.push(workspace); return workspace; },
  };
}

test('scope rejects traversal, aliases, globs, metadata/autoload config and multiple case aliases', () => {
  for (const path of ['/tmp/x', '../x', 'a/../x', 'a//x', 'a\\x', 'C:/x', 'src/*', '.git/config', '.pi/extensions/a.ts', 'src/AGENTS.md', 'package.json', 'src/node_modules/a.ts']) assert.throws(() => validateWritePaths([path]));
  assert.throws(() => validateWritePaths(['src/a.ts', 'src/A.ts']));
  assert.throws(() => validateWritePaths([]));
  validateWritePaths(['src/a.ts', 'test/a.test.ts']);
});

test('writer edits only its private worktree and exports a patch without changing source HEAD/index/files', async t => {
  const f = await fixture(t);
  const base = f.git('rev-parse', 'HEAD');
  const index = await fs.readFile(join(f.root, '.git/index'));
  const workspace = await f.create();
  assert.equal((await fs.stat(workspace.directory)).mode & 0o777, 0o700);
  await workspace.apply(JSON.stringify({ changes: [{ path: 'file.txt', content: 'new\n' }, { path: 'src/new.ts', content: 'export const value = 1;\n' }] }), ['file.txt', 'src/new.ts']);
  assert.equal(await fs.readFile(join(workspace.root, 'file.txt'), 'utf8'), 'new\n');
  assert.equal(await fs.readFile(join(f.root, 'file.txt'), 'utf8'), 'old\n');
  const patch = await workspace.patch(['file.txt', 'src/new.ts'], 100_000);
  assert.match(patch.toString(), /diff --git a\/file.txt b\/file.txt/);
  assert.match(patch.toString(), /src\/new.ts/);
  assert.equal(f.git('rev-parse', 'HEAD'), base);
  assert.ok((await fs.readFile(join(f.root, '.git/index'))).equals(index));
  await workspace.dispose();
  assert.equal((f.git('worktree', 'list', '--porcelain').match(/^worktree /gm) ?? []).length, 1);
});

test('all proposed paths/operations are validated before the first write', async t => {
  const f = await fixture(t); const workspace = await f.create();
  for (const proposal of [
    { changes: [{ path: 'file.txt', content: 'changed' }, { path: 'other.txt', content: 'unauthorized' }] },
    { changes: [{ path: '../outside.txt', content: 'escape' }] },
    { changes: [{ path: 'file.txt', content: 'x', delete: true }] },
    { changes: [{ path: 'file.txt', content: null }] },
    { changes: [{ path: 'file.txt', content: 'x' }, { path: 'file.txt', content: 'y' }] },
    { changes: [{ path: 'file.txt', content: '\x1b[2Jhidden' }] },
    { changes: [], approved: true },
  ]) await assert.rejects(() => workspace.apply(JSON.stringify(proposal), ['file.txt']));
  assert.equal(await fs.readFile(join(workspace.root, 'file.txt'), 'utf8'), 'old\n');
});

test('audit rejects unexpected changes, deletions, symlinks and hardlinks before patch export', async t => {
  const f = await fixture(t); const workspace = await f.create();
  await fs.writeFile(join(workspace.root, 'other.txt'), 'outside scope');
  await assert.rejects(() => workspace.patch(['file.txt'], 100_000), /Out-of-scope/);
  await fs.writeFile(join(workspace.root, 'other.txt'), 'untouched\n');
  await fs.unlink(join(workspace.root, 'other.txt'));
  await assert.rejects(() => workspace.patch(['file.txt'], 100_000), /Deletion/);
  await fs.writeFile(join(workspace.root, 'other.txt'), 'untouched\n');
  const outside = join(f.directory, 'outside'); await fs.writeFile(outside, 'do not change');
  await fs.unlink(join(workspace.root, 'file.txt'));
  await fs.symlink(outside, join(workspace.root, 'file.txt'));
  await assert.rejects(() => workspace.apply('{"changes":[{"path":"file.txt","content":"evil"}]}', ['file.txt']), /Symlink/);
  await fs.unlink(join(workspace.root, 'file.txt'));
  await fs.link(outside, join(workspace.root, 'file.txt'));
  await assert.rejects(() => workspace.patch(['file.txt'], 100_000), /Unsafe/);
  assert.equal(await fs.readFile(outside, 'utf8'), 'do not change');
});

test('out-of-scope empty directories and executable mode escalation are rejected', async t => {
  const f = await fixture(t); const workspace = await f.create();
  await fs.mkdir(join(workspace.root, 'unapproved-dir'));
  await assert.rejects(() => workspace.patch(['file.txt'], 100_000), /Out-of-scope worktree directory/);
  await fs.rmdir(join(workspace.root, 'unapproved-dir'));
  await fs.chmod(join(workspace.root, 'file.txt'), 0o755);
  await assert.rejects(() => workspace.patch(['file.txt'], 100_000), /permission\/executable-mode/);
});

test('partial clone configuration is refused without fetching', async t => {
  const f = await fixture(t);
  f.git('config', 'remote.origin.promisor', 'true');
  await assert.rejects(() => inspectRepository(f.root), /Partial\/promisor/);
});

test('writer rejects dirty/index-hidden changes, staged changes and untracked files', async t => {
  const f = await fixture(t);
  await fs.writeFile(join(f.root, 'file.txt'), 'dirty');
  f.git('update-index', '--assume-unchanged', 'file.txt');
  await assert.rejects(() => inspectRepository(f.root), /unchanged canonical HEAD/);
  f.git('update-index', '--no-assume-unchanged', 'file.txt');
  f.git('add', 'file.txt');
  await assert.rejects(() => inspectRepository(f.root), /staged\/untracked/);
  f.git('reset', '-q', 'HEAD'); await fs.writeFile(join(f.root, 'file.txt'), 'old\n');
  await fs.writeFile(join(f.root, 'untracked'), 'x');
  await assert.rejects(() => inspectRepository(f.root), /staged\/untracked/);
});

test('ignored destinations, path aliases, source changes and changed HEAD cannot be overwritten', async t => {
  const f = await fixture(t, { 'file.txt': 'old\n', '.gitignore': 'ignored.txt\n' });
  const repository = await inspectRepository(f.root);
  await fs.writeFile(join(f.root, 'ignored.txt'), 'private local data');
  await assert.rejects(() => validateWriteScope(repository, ['ignored.txt']), /outside the approved HEAD/);
  await assert.rejects(() => validateWriteScope(repository, ['FILE.txt']), /aliases/);
  await fs.writeFile(join(f.root, 'file.txt'), 'local edit');
  await assert.rejects(() => validateWriteScope(repository, ['file.txt']), /changed since approval/);
  await fs.writeFile(join(f.root, 'file.txt'), 'old\n');
  f.git('commit', '--allow-empty', '-qm', 'new head');
  await assert.rejects(() => WriteWorkspace.create(repository), /changed since approval/);
});

test('snapshots reject tracked symlinks and hardlinks rather than follow them', async t => {
  const f = await fixture(t);
  await fs.link(join(f.root, 'file.txt'), join(f.directory, 'hardlink'));
  await assert.rejects(() => inspectRepository(f.root), /Unsafe link/);
  await fs.unlink(join(f.directory, 'hardlink'));
  await fs.symlink('file.txt', join(f.root, 'link'));
  f.git('add', 'link'); f.git('commit', '-qm', 'symlink');
  await assert.rejects(() => inspectRepository(f.root), /no symlinks\/submodules/);
});

test('hooks, filters, external diff/textconv and fsmonitor are not executed by host worktree operations', async t => {
  const f = await fixture(t, { 'file.txt': 'old\n', '.gitattributes': 'file.txt filter=evil diff=evil\n' });
  const marker = join(f.directory, 'unexpected-effect');
  const command = `touch ${marker}; cat`;
  for (const key of ['filter.evil.clean', 'filter.evil.smudge', 'diff.evil.command', 'diff.evil.textconv', 'core.fsmonitor']) f.git('config', key, command);
  const hook = join(f.root, '.git/hooks/post-checkout');
  await fs.writeFile(hook, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o700 });
  const workspace = await f.create();
  await workspace.apply('{"changes":[{"path":"file.txt","content":"new\\n"}]}', ['file.txt']);
  await workspace.patch(['file.txt'], 100_000);
  await workspace.dispose();
  await assert.rejects(() => fs.stat(marker), { code: 'ENOENT' });
});

for (const cancelled of [true, false]) {
  test(`patch publication rolls back private files on ${cancelled ? 'cancellation during write' : 'disk failure'}`, async () => {
    const controller = new AbortController();
    let path = '', published = false;
    await assert.rejects(() => publishReviewedPatch(Buffer.from('reviewed patch'), controller.signal, () => { published = true; }, async (file, data, options) => {
      assert.equal(typeof file, 'string');
      path = String(file);
      await fs.writeFile(file, data, options);
      if (cancelled) controller.abort(new Error('Cancelled during publication.'));
      else throw new Error('Simulated disk failure.');
    }), cancelled ? /Cancelled during publication/ : /disk failure/);
    assert.equal(published, false);
    assert.ok(path);
    await assert.rejects(() => fs.stat(dirname(path)), { code: 'ENOENT' });
  });
}

test('modified worktree metadata and oversize patches are rejected', async t => {
  const f = await fixture(t); const workspace = await f.create();
  const metadata = await fs.readFile(join(workspace.root, '.git'));
  await fs.writeFile(join(workspace.root, '.git'), 'gitdir: /does/not/exist\n');
  await assert.rejects(() => workspace.patch(['file.txt'], 100_000), /metadata changed/);
  await fs.writeFile(join(workspace.root, '.git'), metadata);
  await workspace.apply('{"changes":[{"path":"file.txt","content":"new\\n"}]}', ['file.txt']);
  await assert.rejects(() => workspace.patch(['file.txt'], 1), /Git operation failed|byte limit/);
});
