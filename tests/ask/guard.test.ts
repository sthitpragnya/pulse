// The model never writes a number: it writes {{vN}} and code fills it in. No rounding is allowed on the model's
// side, so even a correct number typed by hand is rejected. The only rounding is formatValue's, inside a ref.
import { describe, expect, it } from 'vitest';
import { renderReply, type Ref } from '../../src/ask/guard.ts';

const refs: Ref[] = [
  { id: 'v1', display: '1,284' },
  { id: 'v2', display: '-12.5%' },
  { id: 'v3', display: 'previous last 7d' },
  { id: 'v4', display: '$1,284.00' },
  { id: 'v10', display: '412 ms' },
];
const names = ['checkout latency', 'Signups'];
const render = (draft: string, visible = names) => renderReply(draft, refs, visible);

describe('renderReply accepts', () => {
  it.each([
    ['checkout latency was {{v1}}', 'checkout latency was 1,284'],
    ['Signups were {{v1}}, {{v2}} on the {{v3}}.', 'Signups were 1,284, -12.5% on the previous last 7d.'],
    ['Revenue was {{v4}}.', 'Revenue was $1,284.00.'],
    ['{{v10}} against {{v1}}; again {{v1}}.', '412 ms against 1,284; again 1,284.'],
    ['Signups: {{v1}} (change {{v2}}).', 'Signups: 1,284 (change -12.5%).'],
  ])('%s', (draft, text) => {
    expect(render(draft)).toEqual({ ok: true, text });
  });

  it('words that only contain a number word', () => {
    const draft = 'Someone on the phone often mentions the weight and tone of this.';
    expect(render(draft)).toEqual({ ok: true, text: draft });
  });

  it('a name inside a longer name, in either order', () => {
    for (const visible of [['latency', 'double opt-in latency'], ['double opt-in latency', 'latency']]) {
      expect(render('latency was {{v1}}', visible).ok).toBe(true);
    }
  });
});

describe('renderReply rejects', () => {
  it.each([
    // typed numbers, right or wrong
    'Signups were 1,284.', 'Signups were 1284.', 'about 1,300', 'about 1 300', 'about 1.300', 'about 1_300',
    'about 1.3k', '~1300', '1.28e3', 'zero is 0',
    // percent against fraction
    'up 50%', 'a rate of 0.0312', 'a rate of .5', 'up {{v1}}%', 'up {{v1}} ％', 'fifty percent',
    // words
    'roughly twelve hundred', 'Twelve', 'TWELVE', 'one more', 'twenty-one', 'a million', '{{v1}} million',
    '{{v1}} billion', 'a thousand', 'a dozen', 'zero', 'half', 'halved', 'double', 'doubled', 'twice', 'triple',
    'tripled',
    // currency
    '$5', 'US$1,300', '€2k', '₹5 lakh', 'five dollars',
    // negatives
    'down -5', 'down −5', 'minus five',
    // dates, times and ranges are not data either
    'on 2026-12-22', 'in 2026', 'over the last 7 days', 'between 9:00 and 17:00', 'on the 22nd', 'in Q4',
    'the last twenty-four hours', 'from 10–20',
    // digits in any script or form
    '١٢٣', '५', '１２', 'x²', '½', 'Ⅻ', '①',
    // unknown or broken references
    '{{v9}}', '{{v0}}', '{{v11}}', '{{total}}', '{{v1', '{{v١}}',
    // text that changes the value of a reference
    '5{{v1}}', '{{v1}}5', '{{v1}}.5', '{{v1}},000', '{{v1}}{{v10}}', '{{v1}}.{{v10}}', 'down -{{v1}}',
    'down −{{v1}}', '{{v1}}k', '{{v1}}M', '{{v1}}bn',
  ])('%s', (draft) => {
    expect(render(draft)).toEqual({ ok: false, reason: expect.any(String) });
  });

  it('a number in a name that is not visible', () => {
    expect(render('p95 latency was {{v1}}', ['Signups']).ok).toBe(false);
  });

  it('a name followed by more digits', () => {
    expect(render('checkout latency0 was {{v1}}').ok).toBe(false);
  });

  it('a name holding a number, unless it comes through a reference', () => {
    for (const name of ['p95 latency', '1000000 club', 'Top ½', 'Million dollar club', 'Error rate %']) {
      expect(render(`${name} was {{v1}}`, [name]).ok, name).toBe(false);
      expect(renderReply('{{v1}} is up', [{ id: 'v1', display: name }], [name])).toEqual({ ok: true, text: `${name} is up` });
    }
  });

  it('names are removed as whole words only, so a short one cannot break up a number word', () => {
    for (const [draft, name] of [['twelve', 'el'], ['a million', 'll'], ['doubled', 'ub']] as const) {
      expect(render(draft, [name]).ok, draft).toBe(false);
    }
  });
});
