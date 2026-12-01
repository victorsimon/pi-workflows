import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { privateBytes } from '../src/storage.ts';

test('only mutable snapshot readers accept atomically replaced open inodes; artifacts/hardlinks still fail closed', async t => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'pi-snapshot-read-')); t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'snapshot.json'); await fs.writeFile(path, '{}', { mode: 0o600 });
  const file = await fs.open(path); const prototype = Object.getPrototypeOf(file); const stat = prototype.stat; await file.close();
  let links = 0;
  t.mock.method(prototype, 'stat', async function(this: any, ...args: any[]) { const value = await stat.apply(this, args); value.nlink = links; return value; });
  assert.equal((await privateBytes(path, 100, true)).toString(), '{}');
  await assert.rejects(() => privateBytes(path, 100), /Invalid history file/);
  links = 2;
  await assert.rejects(() => privateBytes(path, 100, true), /Invalid history file/);
});
