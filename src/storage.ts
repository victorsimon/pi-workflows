import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

export async function privateDirectory(path: string): Promise<void> {
  await fs.mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw new Error('Workflow history requires an owned private directory without symlinks.');
}
export async function syncDirectory(path: string): Promise<void> {
  const file = await fs.open(path, constants.O_RDONLY);
  try { await file.sync(); } finally { await file.close(); }
}
export async function atomicBytes(path: string, bytes: string | Buffer, max = 1024 * 1024): Promise<void> {
  if (Buffer.byteLength(bytes) > max) throw new Error('History metadata exceeds its size limit.');
  const temporary = `${path}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    const file = await fs.open(temporary, 'wx', 0o600);
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    await fs.rename(temporary, path); renamed = true;
    await syncDirectory(dirname(path));
  } catch (error) {
    await fs.rm(renamed ? path : temporary, { force: true });
    throw error;
  }
}
export const atomicJSON = (path: string, value: unknown) => atomicBytes(path, JSON.stringify(value));
export async function privateBytes(path: string, max: number, allowReplaced = false): Promise<Buffer> {
  const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.nlink !== 1 && !(allowReplaced && stat.nlink === 0)) || stat.size > max || (stat.mode & 0o077) !== 0) throw new Error('Invalid history file type, permissions or size.');
    return await file.readFile();
  } finally { await file.close(); }
}
