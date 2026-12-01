import { Type, type Static } from 'typebox';
import { Compile } from 'typebox/compile';

// shortcut: flat JSON fields only; extend when an actual consumer needs nested objects.
export const OutputContractSchema = Type.Object({
  fields: Type.Array(Type.Object({
    name: Type.String({ pattern: '^[a-zA-Z][a-zA-Z0-9_]{0,31}$' }),
    type: Type.Unsafe<'string' | 'number' | 'boolean' | 'strings'>({ type: 'string', enum: ['string', 'number', 'boolean', 'strings'] }),
  }, { additionalProperties: false }), { minItems: 1, maxItems: 16 }),
}, { additionalProperties: false });
export type OutputContract = Static<typeof OutputContractSchema>;
export const ReviewSchema = Type.Object({
  verdict: Type.Unsafe<'pass' | 'fail'>({ type: 'string', enum: ['pass', 'fail'] }),
  evidenceRefs: Type.Array(Type.String({ maxLength: 129 }), { minItems: 1, maxItems: 128, uniqueItems: true }),
  findings: Type.Array(Type.String({ minLength: 1, maxLength: 2_000 }), { maxItems: 16 }),
}, { additionalProperties: false });
export type Review = Static<typeof ReviewSchema>;
export type Verification = { status: 'not_requested' | 'unverified' | 'passed' | 'failed'; reason: string; scope: string; snapshotHash?: string; checks?: unknown[]; reviewer?: string; review?: Review };
const reviewValidator = Compile(ReviewSchema);

export function parseOutput(text: string, contract: OutputContract): Record<string, unknown> {
  const value = JSON.parse(text) as Record<string, unknown>;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== contract.fields.length) throw new Error('Output contract requires an exact JSON object.');
  for (const field of contract.fields) {
    if (!Object.hasOwn(value, field.name)) throw new Error(`Missing output field: ${field.name}.`);
    const item = value[field.name];
    const valid = field.type === 'strings' ? Array.isArray(item) && item.length <= 256 && item.every(part => typeof part === 'string') : typeof item === field.type && (field.type !== 'number' || Number.isFinite(item));
    if (!valid) throw new Error(`Wrong output type for ${field.name}.`);
  }
  return value;
}
export function parseReview(text: string, required: readonly string[], available: readonly string[]): Review {
  const value = JSON.parse(text);
  if (!reviewValidator.Check(value)) throw new Error('Invalid independent review JSON.');
  const review = value as Review;
  if (!required.every(ref => review.evidenceRefs.includes(ref)) || review.evidenceRefs.some(ref => !available.includes(ref))) throw new Error('Independent review does not reference the exact host evidence.');
  return review;
}
