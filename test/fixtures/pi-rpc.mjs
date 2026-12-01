import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
for (const flag of ['--mode', '--no-session', '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-themes', '--no-approve']) assert.ok(args.includes(flag), flag);
assert.equal(args[args.indexOf('--mode') + 1], 'rpc');
assert.equal(args[args.indexOf('--tools') + 1], 'read,read_chunk,grep,find,ls');
assert.equal(args[args.indexOf('--provider') + 1], 'test');
assert.ok(args[args.indexOf('--extension') + 1].endsWith('/agent-read.ts'));
const effort = args[args.indexOf('--thinking') + 1];
assert.ok(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort));
const model = args[args.indexOf('--model') + 1];
if (model === 'startup-exit') { process.stderr.write('startup failed'); process.exit(7); }
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const response = (command, data) => emit({ type: 'response', id: command.id, command: command.type, success: true, data });
const usage = (input, output, cacheRead, cost) => ({ input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead, cost: { total: cost } });
const message = (text, stopReason = 'stop', errorMessage, timestamp = 2) => ({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason, errorMessage, timestamp, usage: usage(timestamp === 1 ? 3 : 7, timestamp === 1 ? 2 : 3, timestamp === 1 ? 0 : 2, timestamp === 1 ? 0.0002 : 0.0008) } });
let mode = '';
let buffer = '';
let keepAlive;
let timer;
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const command = JSON.parse(buffer.slice(0, newline));
    buffer = buffer.slice(newline + 1);
    if (command.type === 'set_auto_retry') {
      assert.equal(command.enabled, false);
      if (model === 'config-error') emit({ type: 'response', id: command.id, success: false, error: 'configuration rejected' });
      else response(command);
    } else if (command.type === 'set_auto_compaction') {
      assert.equal(command.enabled, false);
      response(command);
    } else if (command.type === 'get_state') {
      response(command, { model: { provider: 'test', id: model === 'wrong-model' ? 'other' : model }, thinkingLevel: model === 'clamped-thinking' ? 'off' : effort });
    } else if (command.type === 'prompt') {
      assert.ok(command.message.startsWith('Delegated exploration task'));
      mode = /case:([a-z-]+)/.exec(command.message)?.[1] ?? 'success';
      if (mode === 'fast') {
        emit(message('Fast result'));
        emit({ type: 'agent_settled', aborted: false });
        response(command, { disposition: 'started' });
        continue;
      }
      if (mode.startsWith('input-')) {
        const inputs = JSON.parse(command.message.slice(command.message.lastIndexOf('\n')+1));
        for (const input of inputs) {
          const data=readFileSync(input.path);
          for(let offset=0;offset<data.length;offset+=8192){
            const end=Math.min(offset+8192,data.length),content=data.subarray(offset,end).toString('utf8'),id=`read-${input.id}-${offset}`;
            const value={path:input.path,offset,nextOffset:end,totalBytes:data.length,content,chunkSha256:createHash('sha256').update(data.subarray(offset,end)).digest('hex')};
            if(mode==='input-wrong')value.content='wrong bytes';
            emit({type:'tool_execution_start',toolCallId:id,toolName:'read_chunk',args:{path:input.path,offset}});
            emit({type:'tool_execution_end',toolCallId:id,toolName:'read_chunk',isError:mode==='input-error',result:{content:[{type:'text',text:JSON.stringify(value)}]}});
            if(mode==='input-partial')break;
          }
        }
      }
      emit({ type: 'tool_execution_start', toolName: `pid:${process.pid}` });
      response(command, { disposition: mode === 'handled' ? 'handled' : 'started' });
      if (mode === 'exit') { process.stderr.write('child crashed'); process.exit(9); }
      if (mode === 'usage-hang') {
        emit({ type: 'message_start', message: { role: 'assistant', timestamp: 2 } });
        emit({ type: 'message_update', usage: usage(7, 1, 2, 0.0006), assistantMessageEvent: { type: 'text_delta', delta: 'Partial' } });
      }
      if (mode === 'hang' || mode === 'ignore-abort' || mode === 'usage-hang') {
        if (mode === 'ignore-abort') process.on('SIGTERM', () => {});
        keepAlive = setInterval(() => {}, 10_000);
        continue;
      }
      if (mode === 'malformed') { process.stdout.write('not JSON\n'); continue; }
      if (mode === 'invalid') { emit(null); continue; }
      if (mode === 'oversize') { process.stdout.write('x'.repeat(4 * 1024 * 1024 + 1)); continue; }
      if (mode === 'aborted') { emit({ type: 'agent_settled', aborted: true }); continue; }
      if (mode === 'provider-error') emit(message('partial answer', 'error', 'provider unavailable'));
      else if (mode === 'length') emit(message('partial answer', 'length'));
      else if (mode === 'empty') emit(message(''));
      else if (mode !== 'missing') {
        emit(message('An earlier response', 'stop', undefined, 1));
        emit({ type: 'message_start', message: { role: 'assistant', timestamp: 2 } });
        emit({ type: 'message_update', usage: usage(7, 1, 2, 0.0006), assistantMessageEvent: { type: 'text_delta', delta: 'Partial' } });
        emit({ type: 'agent_end', messages: [] });
        timer = setTimeout(() => {
          const record = Buffer.from(JSON.stringify(message('Delegated result: café\u2028línea\u2029fin')) + '\r\n');
          const split = record.indexOf(Buffer.from('é')) + 1;
          process.stdout.write(record.subarray(0, split));
          process.stdout.write(record.subarray(split));
          emit({ type: 'agent_settled', aborted: false });
        }, 30);
        continue;
      }
      emit({ type: 'agent_settled', aborted: mode === 'aborted' });
    } else if (command.type === 'get_session_stats') {
      if (mode === 'stats-exit') process.exit(10);
      response(command, { tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, total: 17 }, cost: model === 'bad-stats' ? null : 0.001 });
    } else if (command.type === 'abort' && mode !== 'ignore-abort') {
      clearTimeout(timer);
      clearInterval(keepAlive);
      process.exit(0);
    }
  }
});
process.stdin.on('end', () => { if (mode !== 'ignore-abort') process.exit(0); });
