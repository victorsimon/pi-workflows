import { Type, type Static } from 'typebox';
import { Compile } from 'typebox/compile';
import type { UsageSnapshot } from './usage.ts';

export const LimitsSchema = Type.Object({
  spendingLimits: Type.Optional(Type.Boolean()),
  maxAgents: Type.Optional(Type.Integer({ minimum: 1, maximum: 16 })),
  maxDurationSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 3_600 })),
  maxTokens: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000_000 })),
  maxResultBytesPerNode: Type.Optional(Type.Integer({ minimum: 1, maximum: 4_194_304 })),
  maxResultBytesTotal: Type.Optional(Type.Integer({ minimum: 1, maximum: 16_777_216 })),
  maxReportedCostUSD: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 1_000 })),
}, { additionalProperties: false });
export type LimitInput = Static<typeof LimitsSchema>;
export type Limits = Required<Omit<LimitInput, 'maxReportedCostUSD' | 'spendingLimits'>> & Pick<LimitInput, 'maxReportedCostUSD' | 'spendingLimits'>;
export const DEFAULT_LIMITS: Limits = { maxAgents: 16, maxDurationSeconds: 600, maxTokens: 200_000, maxResultBytesPerNode: 262_144, maxResultBytesTotal: 1_048_576 };
const validator = Compile(LimitsSchema);
export function resolveLimits(input?: LimitInput): Limits {
  if (!validator.Check(input ?? {})) throw new Error('Invalid workflow limits.');
  const overrides = Object.fromEntries(Object.entries(input ?? {}).filter(([, value]) => value !== undefined));
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  if (limits.maxResultBytesPerNode > limits.maxResultBytesTotal) throw new Error('Per-node result budget exceeds total result budget.');
  return limits;
}
export class BudgetExceededError extends Error {}
export type BudgetSnapshot = {
  limits: Limits; launched: number; retainedBytes: number; observedTokens: number;
  reportedCost?: number; usageComplete: boolean; reason?: string;
};

/** Hard launch/retention/deadline limits; token and cost thresholds use observed high-water marks. */
export class RunBudget {
  private launches = new Set<string>();
  private usage = new Map<string, { tokens: number; cost?: number; final: boolean }>();
  private retained = new Set<string>();
  private bytes = 0;
  private reason?: string;
  private deadline: number;
  private timer: ReturnType<typeof setTimeout>;
  readonly limits: Limits;
  private abort: (error: BudgetExceededError) => void;
  private changed: (state: BudgetSnapshot) => void;
  constructor(limits: Limits, abort: (error: BudgetExceededError) => void, changed: (state: BudgetSnapshot) => void = () => {}) {
    this.limits = { ...limits };
    this.abort = abort;
    this.changed = changed;
    this.deadline = performance.now() + limits.maxDurationSeconds * 1_000;
    this.timer = setTimeout(() => this.stop('Workflow duration budget exceeded.'), limits.maxDurationSeconds * 1_000);
    this.timer.unref();
  }
  snapshot(): BudgetSnapshot {
    const entries = [...this.usage.values()];
    const knownCosts = entries.filter(item => item.cost !== undefined);
    return {
      limits: { ...this.limits }, launched: this.launches.size, retainedBytes: this.bytes,
      observedTokens: entries.reduce((sum, item) => sum + item.tokens, 0),
      reportedCost: knownCosts.length ? knownCosts.reduce((sum, item) => sum + item.cost!, 0) : undefined,
      usageComplete: this.launches.size > 0 && entries.length === this.launches.size && entries.every(item => item.final),
      reason: this.reason,
    };
  }
  stop(reason: string): void {
    if (this.reason) return;
    this.reason = reason;
    this.abort(new BudgetExceededError(reason));
    this.changed(this.snapshot());
  }
  check(): void {
    if (performance.now() >= this.deadline) this.stop('Workflow duration budget exceeded.');
    if (this.reason) throw new BudgetExceededError(this.reason);
  }
  reserve(id: string): void {
    this.check();
    if (this.launches.has(id)) throw new Error('Duplicate agent reservation.');
    if (this.launches.size >= this.limits.maxAgents) this.stop('Agent launch budget exceeded.');
    if (this.bytes >= this.limits.maxResultBytesTotal) this.stop('Total result budget is full; no more agents may start.');
    this.check();
    this.launches.add(id);
    this.changed(this.snapshot());
  }
  observe(id: string, snapshot: UsageSnapshot): void {
    if (!this.launches.has(id)) return;
    const old = this.usage.get(id);
    if (!Number.isFinite(snapshot.tokens.total) || snapshot.tokens.total < 0 || (snapshot.cost !== undefined && (!Number.isFinite(snapshot.cost) || snapshot.cost < 0))) { this.stop('Invalid usage telemetry.'); return; }
    this.usage.set(id, {
      tokens: Math.max(old?.tokens ?? 0, snapshot.tokens.total),
      cost: snapshot.cost === undefined ? old?.cost : Math.max(old?.cost ?? 0, snapshot.cost),
      final: snapshot.final,
    });
    const state = this.snapshot();
    if (this.limits.spendingLimits !== false && state.observedTokens >= this.limits.maxTokens) this.stop('Observed token budget reached; actual usage may be higher.');
    if (this.limits.spendingLimits !== false && this.limits.maxReportedCostUSD !== undefined && state.reportedCost !== undefined && state.reportedCost >= this.limits.maxReportedCostUSD) this.stop('Reported cost threshold reached; this is not a billing cap.');
    this.changed(this.snapshot());
  }
  retain(id: string, text: string): void {
    this.check();
    if (!this.launches.has(id) || this.retained.has(id)) throw new Error('Invalid result reservation.');
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > this.limits.maxResultBytesPerNode) this.stop('Per-node result byte budget exceeded.');
    if (this.bytes + bytes > this.limits.maxResultBytesTotal) this.stop('Total result byte budget exceeded.');
    this.check();
    this.bytes += bytes;
    this.retained.add(id);
    this.changed(this.snapshot());
  }
  dispose(): void { clearTimeout(this.timer); }
}
