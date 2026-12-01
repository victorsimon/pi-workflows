import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { defineTool, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

/** Trusted child-only helper: bounded byte pagination, no shell or mutation capability. */
export const readChunkTool = defineTool({
  name: 'read_chunk', label: 'Read complete input by chunks',
  description: 'Read a regular UTF-8 file by byte offset, including long single lines. Read-only, no shell. Returns complete content for this chunk as JSON; follow nextOffset until it equals totalBytes. Default/max limit 8192 bytes. Offsets must be UTF-8 boundaries. Required workflow inputs must be read completely before answering.',
  parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 4096 }), offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })), limit: Type.Optional(Type.Integer({ minimum: 4, maximum: 8192 })) }, { additionalProperties: false }),
  async execute(_id, params, signal, _update, ctx) {
    signal?.throwIfAborted();
    const path = resolve(ctx.cwd, params.path.replace(/^@/, ''));
    const offset = params.offset ?? 0, limit = params.limit ?? 8192;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 4 || limit > 8192) throw new Error('Invalid read_chunk range.');
    const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || !Number.isSafeInteger(stat.size) || offset > stat.size) throw new Error('read_chunk requires a regular file and an in-range byte offset.');
      const bytes = Buffer.alloc(Math.min(limit, stat.size - offset));
      const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
      signal?.throwIfAborted();
      let content: string | undefined, length = bytesRead;
      for (let trim = 0; trim <= Math.min(3, bytesRead); trim++) {
        try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, bytesRead - trim)); length = bytesRead - trim; break; } catch { /* End on a full UTF-8 code point, never silently skip bytes. */ }
      }
      if (content === undefined || (length === 0 && offset < stat.size)) throw new Error('File is not UTF-8 at this offset; use a UTF-8 boundary.');
      const result = { path, offset, nextOffset: offset + length, totalBytes: stat.size, content, chunkSha256: createHash('sha256').update(bytes.subarray(0, length)).digest('hex') };
      const text = JSON.stringify(result);
      if (Buffer.byteLength(text) > 50 * 1024) throw new Error('Chunk metadata/escaping exceeds 50 KiB; request a smaller limit (e.g. 4096). No bytes skipped.');
      return { content: [{ type: 'text', text }], details: result };
    } finally { await file.close(); }
  },
});
export default function childReader(pi: ExtensionAPI) { pi.registerTool(readChunkTool); }
