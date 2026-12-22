// The model never writes a number: it writes {{vN}} and this fills it in. A doubtful draft is rejected, not repaired.
export type Ref = { id: string; display: string }; // "v1" → "1,284"

// shortcut: number words are English only; add a list per language before the model answers in another one.
const UNITS =
  'zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|' +
  'eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|trillion|' +
  'dozen|lakh|crore|bn|third|fifth|eighth|ninth|twelfth|quarter';
const OTHER =
  'half|halves|halved|halving|double[ds]?|doubling|twice|thrice|triple[ds]?|tripling|quadruple[ds]?|quadrupling|' +
  'percent|percentage|per cent';
const NUMERIC = new RegExp(`[\\p{N}%‰‱]|(?<!\\p{L})(?:(?:${UNITS})(?:s|th|ths|fold)?|${OTHER})(?!\\p{L})`, 'iu');

/** True for a name that holds a number in any form: it is never let through as plain text, only as a reference. */
// Both forms: normalising finds full-width words, but turns a numeral such as "Ⅻ" into letters.
export const speaksNumbers = (text: string) => NUMERIC.test(text) || NUMERIC.test(text.normalize('NFKC'));

const MAX_DRAFT = 4000;
const REF = /\{\{(v[0-9]{1,6})\}\}/g;
/** Text beside a reference that changes what its value says. */
const TOUCHING = [
  /\}\}\{\{/, // two references run together
  /[\p{L}\p{N}_\p{Sc}]\{\{|\}\}[\p{L}\p{N}_\p{Sc}]/u, // 5{{v1}}, {{v1}}k, ${{v1}}
  /\}\}[.,](?:\p{N}|\{\{)|\p{N}[.,]\{\{/u,
  /(?:^|[\s(])[\p{Pd}−]\{\{/u, // a minus sign
];

export function renderReply(
  draft: string,
  refs: Ref[],
  names: string[],
): { ok: true; text: string } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (draft.length > MAX_DRAFT) return no('too long');
  if (/\p{Cf}/u.test(draft)) return no('invisible characters');
  if (TOUCHING.some((pattern) => pattern.test(draft))) return no('text joined to a reference');

  const values = new Map(refs.map((r) => [r.id, r.display]));
  if ([...draft.matchAll(REF)].some((m) => !values.has(m[1]!))) return no('unknown reference');
  let rest = draft.replace(REF, ' ');
  if (/[{}]/.test(rest)) return no('broken reference');

  // Longest first, so a name inside a longer one does not break it up.
  for (const name of names.filter((n) => n && !speaksNumbers(n)).sort((a, b) => b.length - a.length)) {
    const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    rest = rest.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])`, 'gu'), ' ');
  }
  if (speaksNumbers(rest)) return no('a number not taken from a reference');
  // One pass, so a value that looks like a reference is not expanded again.
  return { ok: true, text: draft.replace(REF, (_, id: string) => values.get(id)!) };
}
