// The model never writes a number: it writes {{vN}} and this fills it in. A doubtful draft is rejected, not repaired.
// "v1" → "1,284". `kind` is set for the words that may follow another reference; a value has none.
export type Ref = { id: string; display: string; kind?: 'period' | 'name' };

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
// Domain names ignore case, so any "letters.letters" is one; a missing space after a full stop costs the template.
const DOTTED = /[\p{L}\p{N}-][.。]\p{L}{2}/u;

/** A web address or a bare domain: `evil.Page`, but not `e.g.`. */
const holdsLink = (text: string) => ADDRESS.test(text) || DOTTED.test(text);

const MAX_DRAFT = 4000;
const REF = /\{\{(v[0-9]{1,6})\}\}/g;
/** Short forms of large numbers, as in "45 mn". */
const SHORT = '(?:k|m|b|t|bn|mn|mm|mil|mio|tn|lacs?|crs?|grand)(?!\\p{L})';
/** Text beside a reference that changes what its value says. */
const TOUCHING = [
  /\}\}\{\{/, // two references run together
  /[\p{L}\p{N}_\p{Sc}]\{\{|\}\}[\p{L}\p{N}_\p{Sc}]/u, // 5{{v1}}, {{v1}}k, ${{v1}}
  /\}\}[.,](?:\p{N}|\{\{)|\p{N}[.,]\{\{/u,
  /(?:^|[\s(])[\p{Pd}−]\{\{/u, // a minus sign
  /\+\s*\{\{/, // the value carries its own sign
  // Whatever stands between, but for the end of a clause: *45* M, 45 (M), 45-M
  new RegExp(`\\}\\}[^\\p{L}\\p{N}{}.,;:!?]+${SHORT}`, 'iu'),
];

/** Each reference and the one that follows it after only spaces and emphasis marks. */
const SIDE_BY_SIDE = /\{\{v[0-9]{1,6}\}\}(?:[^\S\n]|[*_~`])+(?=\{\{(v[0-9]{1,6})\}\})/g;

/** May this follow another reference (R89)? Not a value ("1 284"), nor a name that reads as part of the number. */
function mayFollow(ref: Ref | undefined): boolean {
  if (ref?.kind !== 'name') return ref?.kind === 'period';
  const name = ref.display.normalize('NFKC'); // a full-width M reads like any other
  const [first] = name.split(/\s/);
  const numberWord = speaksNumbers(first!) && !/\p{N}/u.test(first!); // "Million users", but not "p95 latency"
  return /^\p{L}/u.test(name) && !numberWord && !new RegExp(`^${SHORT}`, 'iu').test(name);
}

export function renderReply(
  draft: string,
  refs: Ref[],
  _names: string[], // no name is exempt (R64)
): { ok: true; text: string } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (draft.length > MAX_DRAFT) return no('too long');
  if (/\p{Cf}/u.test(draft)) return no('invisible characters');
  const seen = draft.replace(HIDDEN, '').normalize('NFKC').replace(ITALIC_REF, '$1');
  if (TOUCHING.some((pattern) => pattern.test(seen))) return no('text joined to a reference');
  const second = (id: string) => mayFollow(refs.find((r) => r.id === id));
  if ([...seen.matchAll(SIDE_BY_SIDE)].some((m) => !second(m[1]!))) return no('two references side by side');

  const values = new Map(refs.map((r) => [r.id, r.display]));
  if ([...draft.matchAll(REF)].some((m) => !values.has(m[1]!))) return no('unknown reference');
  const rest = draft.replace(REF, ' ');
  if (/[{}]/.test(rest)) return no('broken reference');

  if (speaksNumbers(rest.replace(NOT_A_COUNT, ' '))) return no('a number not taken from a reference');
  // A reference stands as a letter, so "{{v1}}.com" is seen as the address it would make.
  if (holdsLink(seen.replace(REF, 'x'))) return no('a web address');
  // One pass, so a value that looks like a reference is not expanded again.
  return { ok: true, text: draft.replace(REF, (_, id: string) => values.get(id)!) };
}
