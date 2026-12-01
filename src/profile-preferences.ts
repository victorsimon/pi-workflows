import * as fs from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Compile } from 'typebox/compile';
import { digest } from './evidence.ts';
import { atomicJSON, privateBytes, privateDirectory } from './storage.ts';
import { ModelProfileSchema, REASONING_LEVELS, type ModelProfile, type ModelProfiles, type ReasoningLevel } from './plan.ts';

const validator = Compile(ModelProfileSchema);
const canonical = (cwd: string) => fs.realpath(cwd).catch(() => resolve(cwd));
function validProfile(value: unknown): value is ModelProfile {
  return validator.Check(value) && [value.provider, value.model].every(text => text.trim() && text.isWellFormed() && !text.startsWith('-') && !/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u.test(text));
}
export async function profilePreference(root: string, cwd: string, level: ReasoningLevel): Promise<ModelProfile | undefined> {
  if (!REASONING_LEVELS.includes(level)) throw new Error('Invalid reasoning category.');
  cwd = await canonical(cwd);
  try {
    const value = JSON.parse((await privateBytes(join(root, 'preferences', digest(cwd), `${level}.json`), 8192)).toString());
    if (value.version !== 1 || value.cwd !== cwd || value.level !== level || !validProfile(value.profile)) throw new Error('Invalid category preference; no model or effort will be inferred.');
    return value.profile;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
/** Per-category atomic files preserve other categories; last confirmed write wins, never an approval. */
export async function saveProfilePreferences(root: string, cwd: string, profiles: ModelProfiles, signal?: AbortSignal): Promise<void> {
  cwd = await canonical(cwd);
  const directory = join(root, 'preferences', digest(cwd));
  await privateDirectory(root); await privateDirectory(join(root, 'preferences')); await privateDirectory(directory);
  for (const level of REASONING_LEVELS) {
    const profile = profiles[level]; if (!profile) continue;
    if (!validProfile(profile)) throw new Error('Invalid category preference.');
    signal?.throwIfAborted();
    await atomicJSON(join(directory, `${level}.json`), { version: 1, cwd, level, profile });
  }
}
