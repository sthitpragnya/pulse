/**
 * The values at `a.b`, `a[0]` or `a[*].b`. Where there is nothing, the place holds undefined, so rows of two paths
 * stay aligned. Only own properties are followed.
 */
export function readPath(json: unknown, path: string): unknown[] {
  let found = [json];
  for (const part of path.match(/[^.[\]]+|\[(\d+|\*)\]/g) ?? []) {
    // flatMap: every step returns a list, so an array that is itself a value stays whole.
    found = found.flatMap((value) => {
      if (part === '[*]') return Array.isArray(value) ? value : [undefined];
      if (part.startsWith('[')) return [Array.isArray(value) ? value[Number(part.slice(1, -1))] : undefined];
      const isObject = value !== null && typeof value === 'object' && !Array.isArray(value);
      return [isObject && Object.hasOwn(value, part) ? (value as Record<string, unknown>)[part] : undefined];
    });
  }
  return found;
}
