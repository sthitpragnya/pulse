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

/** Accents, underlines and invisible joiners would otherwise split a number word. */
const HIDDEN = /[\p{M}\p{Default_Ignorable_Code_Point}]/gu;

/** True for text that holds a number in any form. Such a metric name reaches a reply only as a reference (R64). */
// Both forms: decomposing finds full-width and accented words, but turns a numeral such as "Ⅻ" into letters.
export const speaksNumbers = (text: string) =>
  [text, text.normalize('NFKD')].some((form) => NUMERIC.test(form.replace(HIDDEN, '')));

/** Phrases where "one" counts nothing. A hyphen after it ("this one-half") is not one of them. */
const NOT_A_COUNT = /(?<![\p{L}\p{N}])(?:which|no|this|that)[ \t]+one(?![\p{L}\p{N}\p{Pd}])/giu;
/** Slack italics around a single value. */
const ITALIC_REF = /(?<![\p{L}\p{N}_])_(\{\{v[0-9]{1,6}\}\})_(?![\p{L}\p{N}_])/gu;

// Names that look like domains come in by reference, so only the model's own text is searched (R86).
const ADDRESS = /:\/\/|www\.|mailto:/i;
const DOTTED = /[\p{L}\p{N}-][.。](xn--[a-z0-9-]+|\p{L}{2,})(?![\p{L}\p{N}-])/giu;
/** Endings that are a domain however they are written; any other capitalised word starts a sentence. */
const COMMON_TLD = new Set(
  'com net org io ai co app dev xyz info biz me ly gg link top shop site online tech cloud ru cn tk uk de example test'
    .split(' '),
);

/** A web address or a bare domain: `evil.example`, but not `e.g.` or `week.Next`. */
const holdsLink = (text: string) =>
  ADDRESS.test(text) ||
  [...text.matchAll(DOTTED)].some(([, end]) => !/^\p{Lu}\p{Ll}+$/u.test(end!) || COMMON_TLD.has(end!.toLowerCase()));

const MAX_DRAFT = 4000;
const REF = /\{\{(v[0-9]{1,6})\}\}/g;
/** Text beside a reference that changes what its value says. */
const TOUCHING = [
  /\}\}\{\{/, // two references run together
  /[\p{L}\p{N}_\p{Sc}]\{\{|\}\}[\p{L}\p{N}_\p{Sc}]/u, // 5{{v1}}, {{v1}}k, ${{v1}}
  /\}\}[.,](?:\p{N}|\{\{)|\p{N}[.,]\{\{/u,
  /(?:^|[\s(])[\p{Pd}−]\{\{/u, // a minus sign
  /\+\s*\{\{/, // the value carries its own sign
  /\}\}[^\S\n]+\{\{/, // "1 284"
  /\}\}\s+(?:k|m|grand)(?!\p{L})/iu,
];

export function renderReply(
  draft: string,
  refs: Ref[],
  _names: string[], // no name is exempt (R64)
): { ok: true; text: string } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (draft.length > MAX_DRAFT) return no('too long');
  if (/\p{Cf}/u.test(draft)) return no('invisible characters');
  const seen = draft.replace(HIDDEN, '').replace(ITALIC_REF, '$1');
  if (TOUCHING.some((pattern) => pattern.test(seen))) return no('text joined to a reference');

  const values = new Map(refs.map((r) => [r.id, r.display]));
  if ([...draft.matchAll(REF)].some((m) => !values.has(m[1]!))) return no('unknown reference');
  const rest = draft.replace(REF, ' ');
  if (/[{}]/.test(rest)) return no('broken reference');

  if (speaksNumbers(rest.replace(NOT_A_COUNT, ' '))) return no('a number not taken from a reference');
  // A reference stands as a letter, so "{{v1}}.com" is seen as the address it would make.
  if (holdsLink(seen.replace(REF, 'x').normalize('NFKC'))) return no('a web address');
  // One pass, so a value that looks like a reference is not expanded again.
  return { ok: true, text: draft.replace(REF, (_, id: string) => values.get(id)!) };
}
