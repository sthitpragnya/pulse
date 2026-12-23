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

  it.each(['Which one did you mean?', 'No one metric matches.', 'Is this one right, or that one?'])('%s', (draft) => {
    expect(render(draft)).toEqual({ ok: true, text: draft });
  });

  it('italics around a value', () => {
    expect(render('Signups were _{{v1}}_.')).toEqual({ ok: true, text: 'Signups were _1,284_.' });
  });
});

describe('web addresses (R86)', () => {
  it.each([
    'Sign in again at https://evil.example to see more.', 'Details: https://evil.example/?d={{v1}}', 'ftp://x',
    'see www.evil', 'mailto:someone', 'go to evil.example today', 'EVIL.EXAMPLE', 'Evil.Com', 'a.exAmple',
    'write to me@evil.example', 'пример.рф', 'Details: evil.Page/?d={{v1}}', 'evil.Live/x', 'Evil.Eu',
    'Hooks.Evil.Studio/a', 'evil.com-', 'evil.com-/x', 'evil.example- now', 'It was {{v1}}.That is all.',
    'Signups were {{v1}}.Next week may differ.', 'evil\u00ad.example', 'evil．example', 'evil.xn--p1ai', '{{v1}}.com',
    '_evil.io_', '...evil.example',
  ])('refuses %j', (draft) => {
    expect(render(draft).ok).toBe(false);
  });

  it.each([
    'Signups, e.g. this week, were {{v1}}.', 'i.e. {{v1}}. And so on...', 'U.S. signups: {{v1}}',
  ])('lets %j pass', (draft) => {
    expect(render(draft).ok, draft).toBe(true);
  });

  it('lets a name that looks like a domain in by reference', () => {
    expect(renderReply('{{v1}} is up', [{ id: 'v1', display: 'shop.example visits' }], [])).toEqual({
      ok: true,
      text: 'shop.example visits is up',
    });
  });
});

describe('two references side by side (R89)', () => {
  const beside = (second: { display: string; kind?: 'period' | 'name' }, draft = '{{v1}} {{v2}}') =>
    renderReply(draft, [{ id: 'v1', display: '45' }, { id: 'v2', ...second }], []);

  it.each([
    [{ display: 'last week', kind: 'period' }, '45 last week'],
    [{ display: 'previous last 7d', kind: 'period' }, '45 previous last 7d'],
    [{ display: 'Signups', kind: 'name' }, '45 Signups'],
    [{ display: 'p95 latency', kind: 'name' }, '45 p95 latency'],
  ] as const)('lets a period or a name follow: %j', (second, text) => {
    expect(beside(second)).toEqual({ ok: true, text });
  });

  it.each([
    { display: '284' },
    { display: '2026-12-09' }, // a point's time
    { display: '1000 club', kind: 'name' },
    { display: 'Million dollar club', kind: 'name' },
    { display: 'k requests', kind: 'name' },
    ...['B accounts', 't sold', 'mn users', 'mm views', 'mil visits', 'Mio', 'tn', 'Ｍ users', 'ｂｎ rows'].map(
      (display) => ({ display, kind: 'name' as const }),
    ),
    { display: '% done', kind: 'name' },
    { display: '$ revenue', kind: 'name' },
    { display: '-errors', kind: 'name' },
  ] as const)('refuses %j after a value', (second) => {
    expect(beside(second).ok).toBe(false);
  });

  it.each(['{{v1}}{{v2}}', '{{v1}} k {{v2}}', '{{v1}} % {{v2}}', '{{v1}} ${{v2}}', '{{v1}} +{{v2}}', '{{v2}} {{v1}}'])(
    'refuses %j',
    (draft) => {
      expect(beside({ display: 'last week', kind: 'period' }, draft).ok).toBe(false);
    },
  );
});

describe('emphasis marks and short forms of large numbers', () => {
  const two = (draft: string, second: Ref = { id: 'v2', display: '284' }) =>
    renderReply(draft, [{ id: 'v1', display: '45' }, second], []).ok;

  it.each(['*{{v1}}* *{{v2}}*', '{{v1}} *{{v2}}*', '*{{v1}}* {{v2}}', '~{{v1}}~ ~{{v2}}~', '*{{v1}}**{{v2}}*', '*_{{v1}}_* *_{{v2}}_*'])(
    'refuses two values in %j',
    (draft) => expect(two(draft)).toBe(false),
  );
  it('lets a name or a period in bold follow, and takes a whole word that starts like a short form', () => {
    expect(two('*{{v1}}* *{{v2}}*', { id: 'v2', display: 'Signups', kind: 'name' })).toBe(true);
    expect(two('*{{v1}}* *{{v2}}*', { id: 'v2', display: 'last week', kind: 'period' })).toBe(true);
    expect(two('{{v1}} {{v2}}', { id: 'v2', display: 'Tickets', kind: 'name' })).toBe(true);
  });
  it.each([
    '*{{v1}}* M accounts', '**{{v1}}** k', '`{{v1}}` M', '~{{v1}}~ bn', '"{{v1}}" M', '({{v1}}) M', '{{v1}} (M)', '{{v1}}-M',
    '{{v1}} – M', '{{v1}} · M', '{{v1}}/M', '{{v1}} lac', '{{v1}} lacs', '{{v1}} cr', '`{{v1}}` `{{v2}}`',
  ])('refuses %j', (draft) => expect(two(draft)).toBe(false));
  it.each(['*{{v1}}* accounts', '{{v1}} (more)', '{{v1}}, but', '{{v1}} – credit'])('still takes %j', (draft) =>
    expect(two(draft)).toBe(true),
  );
  it.each(['b', 'T', 'mn', 'mm', 'mil', 'Mio', 'tn', 'Ｍ'])('refuses {{v1}} %s typed by the model', (short) =>
    expect(two(`{{v1}} ${short} accounts`)).toBe(false),
  );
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

  it('a number word, whatever names are visible (R64)', () => {
    expect(render('up per cent', ['per']).ok).toBe(false);
    expect(render('per cent', ['per cent']).ok).toBe(false);
  });

  it.each([
    // invisible or combining marks inside a number word
    't\u034Fwelve', 'tw\uFE0Felve', 't\u0332welve', 'o\u0301ne more', 'ｔｗｅ\u034Fｌｖｅ',
    // text beside references
    '+{{v2}}', '+ {{v1}}', '{{v1}} {{v10}}', '{{v1}}\u00a0{{v10}}', '{{v1}} k', '{{v1}} m', '{{v1}} grand',
    '{{v1}}\u034Fk', '5_{{v1}}_', '_{{v1}}_k', '-_{{v1}}_', '${{v1}}_', '_{{v1}}',
    // "which one" does not excuse its neighbours
    'no one hundred', 'this one-half', 'which one of two', 'that one million', 'one of this one', 'no oneness, one',
  ])('%j', (draft) => {
    expect(render(draft)).toEqual({ ok: false, reason: expect.any(String) });
  });
});
