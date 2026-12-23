import { SourceError } from '../contracts/connector.ts';

// Both bound the work on one reply, which nothing can interrupt (R76).
const MAX_STEPS = 20;
const MAX_VALUES = 50_000;

/**
 * The values at `a.b`, `a[0]` or `a[*].b`. Where there is nothing, the place holds undefined, so rows of two paths
 * stay aligned. Only own properties are followed.
 */
export function readPath(json: unknown, path: string): unknown[] {
  let found = [json];
  const steps = path.match(/[^.[\]]+|\[(\d+|\*)\]/g) ?? [];
  if (steps.length > MAX_STEPS) throw new SourceError(`The path has more than ${MAX_STEPS} steps`);
  for (const part of steps) {
    // flatMap: every step returns a list, so an array that is itself a value stays whole.
    found = found.flatMap((value) => {
      if (part === '[*]') return Array.isArray(value) ? value : [undefined];
      if (part.startsWith('[')) return [Array.isArray(value) ? value[Number(part.slice(1, -1))] : undefined];
      const isObject = value !== null && typeof value === 'object' && !Array.isArray(value);
      return [isObject && Object.hasOwn(value, part) ? (value as Record<string, unknown>)[part] : undefined];
    });
    if (found.length > MAX_VALUES) throw new SourceError('The path finds more than 50,000 values');
  }
  return found;
}
