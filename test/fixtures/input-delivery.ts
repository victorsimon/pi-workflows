// Test-only simulated model transport: exercise real chunk reader/tracker, never provider calls.
import { readChunkTool } from '../../src/agent-read.ts';
import { InputTracker } from '../../src/inputs.ts';
import type { runAgent } from '../../src/agent.ts';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
export const withInputDelivery = (delegate: typeof runAgent): typeof runAgent => async options => {
  const tracker = await InputTracker.create(options.requiredInputs ?? []);
  for (const input of options.requiredInputs ?? []) {
    let offset = 0;
    while (offset < input.bytes) {
      const args = { path: input.path, offset }, id = `${input.id}-${offset}`;
      const result = await readChunkTool.execute(id, args, options.signal, undefined, { cwd: options.cwd } as ExtensionToolContext);
      tracker.observe({ type: 'tool_execution_start', toolCallId: id, toolName: 'read_chunk', args }, options.cwd);
      tracker.observe({ type: 'tool_execution_end', toolCallId: id, isError: false, result }, options.cwd);
      offset = result.details.nextOffset;
    }
  }
  const result = await delegate(options);
  return { ...result, inputCoverage: tracker.coverage() };
};
