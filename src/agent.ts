import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JsonAgentSessionEvent, RpcCommand, RpcResponse, SessionStats } from '@earendil-works/pi-coding-agent';
import { UsageTracker, type UsageSnapshot } from './usage.ts';
import { EFFORTS, type Effort } from './plan.ts';
import { InputTracker, requireCoverage, delegatedMessage, type InputArtifact, type InputCoverage } from './inputs.ts';

export const AGENT_TOOLS = ['read', 'read_chunk', 'grep', 'find', 'ls'] as const;
const MAX_RECORD = 4 * 1024 * 1024;
const MAX_STREAM = 32 * 1024 * 1024;
export type AgentResult = { text: string; tokens: SessionStats['tokens']; cost: number; inputCoverage?: InputCoverage[] };
export type AgentOutcome = 'completed' | 'failed' | 'cancelled' | 'timed_out';
export type AgentEvent =
  | { type: 'input-coverage'; coverage: InputCoverage[] }
  | { type: 'started' }
  | { type: 'configured'; provider: string; model: string; effort: Effort }
  | { type: 'usage'; usage: UsageSnapshot }
  | { type: 'cleanup'; outcome: AgentOutcome; error?: string };
export type AgentOptions = {
  task: string;
  cwd: string;
  provider: string;
  model: string;
  effort?: Effort;
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (tool: string) => void;
  onEvent?: (event: AgentEvent) => void;
  cliPath?: string;
  requiredInputs?: InputArtifact[];
};

/** One prompt, one child; discovery disabled, only our trusted read_chunk helper. No shell/writes or filesystem sandbox. */
export async function runAgent(options: AgentOptions): Promise<AgentResult> {
  options.signal?.throwIfAborted();
  if (typeof options.task !== 'string' || !options.task.trim() || options.task.length > 16_000) throw new Error('Task must contain 1–16000 characters.');
  for (const value of [options.provider, options.model]) {
    if (typeof value !== 'string' || !value.trim() || value.startsWith('-') || /[\r\n\0]/.test(value) || value.length > 256) throw new Error('An explicit provider and model are required.');
  }
  const effort = options.effort ?? 'off';
  if (!EFFORTS.includes(effort)) throw new Error('Unsupported effort.');
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) throw new Error('Deadline must be 1–600000 milliseconds.');
  const cwd = realpathSync(options.cwd);
  if (!statSync(cwd).isDirectory()) throw new Error('Agent cwd must be a directory.');
  const cliPath = options.cliPath ?? join(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))), 'cli.js');
  const inputs = await InputTracker.create(options.requiredInputs ?? []);
  options.signal?.throwIfAborted();
  const child = spawn(process.execPath, [
    cliPath, '--mode', 'rpc', '--no-session', '--offline',
    '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-themes', '--no-approve',
    '--extension', fileURLToPath(new URL('./agent-read.ts', import.meta.url)),
    '--tools', AGENT_TOOLS.join(','), '--provider', options.provider, '--model', options.model, '--thinking', effort,
  ], { cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8_000); });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  let outcome: AgentOutcome = 'failed';
  let failure: string | undefined;
  const usage = new UsageTracker();
  const emit = (event: AgentEvent) => {
    // An observer must never prevent process cleanup or change the delegated task's outcome.
    try { options.onEvent?.(event); } catch { /* UI observers are best-effort. */ }
  };
  try {
    // A one-shot transport observes process exits directly; RpcClient's event wait has no exit notification.
    return await new Promise<AgentResult>((resolve, reject) => {
      let done = false;
      let buffer = '';
      let bytes = 0;
      let accepted = false;
      let settled = false;
      let requestedStats = false;
      let last: Extract<JsonAgentSessionEvent, { type: 'message_end' }>['message'] | undefined;
      const fail = (error: unknown, reason: AgentOutcome = 'failed') => {
        if (done) return;
        done = true;
        outcome = reason;
        const problem = error instanceof Error ? error : new Error(String(error));
        failure = problem.message;
        reject(problem);
      };
      const send = (command: RpcCommand) => {
        if (done) return;
        child.stdin.write(JSON.stringify(command) + '\n', error => { if (error) fail(error); });
      };
      const finish = () => {
        if (!accepted || !settled || requestedStats || done) return;
        if (last?.role !== 'assistant' || last.stopReason !== 'stop') {
          fail(new Error(`Agent did not finish successfully (${last?.role === 'assistant' ? last.stopReason : 'no final response'}). ${last?.role === 'assistant' ? last.errorMessage ?? '' : ''}`));
          return;
        }
        requestedStats = true;
        send({ id: 'stats', type: 'get_session_stats' });
      };
      const record = (value: unknown) => {
        if (!value || typeof value !== 'object' || !('type' in value)) throw new Error('Invalid RPC record.');
        const event = value as RpcResponse | JsonAgentSessionEvent;
        if (inputs.observe(event, cwd)) emit({ type: 'input-coverage', coverage: inputs.coverage() });
        if (event.type !== 'response') {
          const snapshot = usage.observe(event);
          if (snapshot) emit({ type: 'usage', usage: snapshot });
        }
        if (event.type === 'response') {
          if (!event.success) throw new Error(`Agent RPC failed: ${event.error}`);
          if (event.id === 'retry') send({ id: 'compaction', type: 'set_auto_compaction', enabled: false });
          else if (event.id === 'compaction') send({ id: 'configuration', type: 'get_state' });
          else if (event.id === 'configuration') {
            const state = ('data' in event ? event.data : undefined) as { model?: { provider?: string; id?: string }; thinkingLevel?: string } | undefined;
            if (state?.model?.provider !== options.provider || state.model.id !== options.model || state.thinkingLevel !== effort) throw new Error('Child configuration differs from the approved model/effort; no task sent.');
            emit({ type: 'configured', provider: options.provider, model: options.model, effort });
            send({ id: 'task', type: 'prompt', message: delegatedMessage(options.task) });
          }
          else if (event.id === 'task') {
            if (!('data' in event) || (event.data as { disposition?: string })?.disposition !== 'started') throw new Error('Agent did not start the delegated task.');
            accepted = true;
            emit({ type: 'started' });
            finish();
          } else if (event.id === 'stats') {
            const stats = ('data' in event ? event.data : undefined) as SessionStats | undefined;
            if (!stats?.tokens || !['input', 'output', 'cacheRead', 'cacheWrite', 'total'].every(key => Number.isFinite(stats.tokens[key as keyof SessionStats['tokens']]) && stats.tokens[key as keyof SessionStats['tokens']] >= 0) || !Number.isFinite(stats.cost) || stats.cost < 0) throw new Error('Invalid agent usage statistics.');
            if (!requestedStats || last?.role !== 'assistant') throw new Error('Unexpected agent statistics.');
            const text = last.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
            if (!text.trim()) throw new Error('Agent returned no final text.');
            if (!text.isWellFormed()) throw new Error('Agent returned malformed Unicode; no lossy normalization permitted.');
            emit({ type: 'usage', usage: { tokens: stats.tokens, cost: stats.cost, final: true } });
            requireCoverage(options.requiredInputs ?? [], inputs.coverage());
            done = true;
            outcome = 'completed';
            resolve({ text, tokens: stats.tokens, cost: stats.cost, inputCoverage: inputs.coverage() });
          }
        } else if (event.type === 'message_end' && event.message.role === 'assistant') {
          last = event.message;
        } else if (event.type === 'tool_execution_start') {
          options.onProgress?.(event.toolName);
        } else if (event.type === 'agent_settled') {
          if (event.aborted) { fail(new Error('Delegated agent was aborted.'), 'cancelled'); return; }
          settled = true;
          finish();
        }
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (done) return;
        try {
          bytes += Buffer.byteLength(chunk);
          if (bytes > MAX_STREAM) throw new Error('Agent RPC stream exceeds 32 MiB.');
          buffer += chunk;
          let newline: number;
          while ((newline = buffer.indexOf('\n')) !== -1) {
            if (Buffer.byteLength(buffer.slice(0, newline)) > MAX_RECORD) throw new Error('Agent RPC record exceeds 4 MiB.');
            const line = buffer.slice(0, newline).replace(/\r$/, '');
            buffer = buffer.slice(newline + 1);
            record(JSON.parse(line));
            if (done) return;
          }
          if (Buffer.byteLength(buffer) > MAX_RECORD) throw new Error('Agent RPC record exceeds 4 MiB.');
        } catch (error) { fail(error); }
      });
      child.on('error', error => fail(error));
      child.stdin.on('error', error => fail(error));
      child.on('close', (code, signal) => fail(new Error(`Agent process exited before completion (code=${code}, signal=${signal}). ${stderr}`)));
      abort = () => fail(options.signal?.reason ?? new Error('Agent cancelled.'), 'cancelled');
      options.signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => fail(new Error(`Agent deadline exceeded (${timeoutMs} ms).`), 'timed_out'), timeoutMs);
      if (options.signal?.aborted) abort();
      else send({ id: 'retry', type: 'set_auto_retry', enabled: false });
    });
  } finally {
    if (options.requiredInputs?.length) emit({ type: 'input-coverage', coverage: inputs.coverage() });
    emit({ type: 'cleanup', outcome, error: failure });
    clearTimeout(timer);
    if (abort) options.signal?.removeEventListener('abort', abort);
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    };
    if (!child.stdin.destroyed) child.stdin.end(JSON.stringify({ type: 'abort' }) + '\n');
    const terminate = setTimeout(() => kill('SIGTERM'), 500);
    const force = setTimeout(() => kill('SIGKILL'), 1_500);
    try { await closed; }
    finally { clearTimeout(terminate); clearTimeout(force); }
  }
}
