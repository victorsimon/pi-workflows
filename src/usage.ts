import type { JsonAgentSessionEvent, SessionStats } from '@earendil-works/pi-coding-agent';

export type UsageSnapshot = { tokens: SessionStats['tokens']; cost?: number; final: boolean };
const keys = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const;

export function totalUsage(snapshots: readonly (UsageSnapshot | undefined)[]): UsageSnapshot | undefined {
  const known = snapshots.filter((value): value is UsageSnapshot => value !== undefined);
  if (!known.length) return undefined;
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  for (const snapshot of known) for (const key of keys) tokens[key] += snapshot.tokens[key];
  return {
    tokens,
    cost: known.every(value => value.cost !== undefined) ? known.reduce((sum, value) => sum + value.cost!, 0) : undefined,
    final: known.length === snapshots.length && known.every(value => value.final),
  };
}

function snapshot(value: unknown): UsageSnapshot | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const usage = value as Record<string, unknown>;
  const raw = { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, total: usage.totalTokens };
  if (!keys.every(key => typeof raw[key] === 'number' && Number.isFinite(raw[key]) && raw[key] >= 0)) return undefined;
  const tokens = raw as SessionStats['tokens'];
  // Pi sends zero-filled usage before a provider reports any; that is unknown, not free.
  if (keys.every(key => tokens[key] === 0)) return undefined;
  const cost = (usage.cost as { total?: unknown } | undefined)?.total;
  return { tokens, cost: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined, final: false };
}

/** Replace cumulative snapshots per assistant message; never sum streaming deltas as separate turns. */
export class UsageTracker {
  private messages = new Map<string, { usage?: UsageSnapshot; ended: boolean }>();
  private current?: string;
  private sequence = 0;

  observe(event: JsonAgentSessionEvent): UsageSnapshot | undefined {
    if (event.type === 'message_start' && event.message.role === 'assistant') {
      const key = this.key(event.message.timestamp) ?? `message-${++this.sequence}`;
      if (this.messages.get(key)?.ended) return undefined;
      this.current = key;
      if (!this.messages.has(key)) this.messages.set(key, { ended: false });
    } else if (event.type === 'message_update') {
      if (!this.current) return undefined;
      const message = this.messages.get(this.current)!;
      if (message.ended) return undefined;
      const usage = snapshot(event.usage);
      if (!usage) return undefined;
      message.usage = usage;
      return this.total();
    } else if (event.type === 'message_end' && event.message.role === 'assistant') {
      const key = this.key(event.message.timestamp) ?? this.current ?? `message-${++this.sequence}`;
      if (this.messages.get(key)?.ended) return undefined;
      const usage = snapshot(event.message.usage) ?? this.messages.get(key)?.usage;
      this.messages.set(key, { usage, ended: true });
      if (this.current === key) this.current = undefined;
      return usage ? this.total() : undefined;
    }
    return undefined;
  }

  private key(timestamp: unknown): string | undefined {
    return typeof timestamp === 'number' && Number.isFinite(timestamp) ? `timestamp-${timestamp}` : undefined;
  }

  private total(): UsageSnapshot | undefined {
    return totalUsage([...this.messages.values()].map(message => message.usage));
  }
}
