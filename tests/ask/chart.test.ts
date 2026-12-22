import { readdirSync } from 'node:fs';
import { Resvg } from '@resvg/resvg-js';
import { describe, expect, it, vi } from 'vitest';
import { renderChartSvg, renderPng } from '../../src/ask/chart.ts';
import type { ChartSpec } from '../../src/contracts/ask.ts';

const KINDS = ['line', 'bar', 'histogram'] as const;
type Series = ChartSpec['series'];
const points = (...ys: number[]) => ys.map((y, i) => ({ x: `Dec ${i + 1}`, y }));
const spec = (kind: ChartSpec['kind'], series: Series, title = 'Signups', unit = 'count'): ChartSpec => ({
  kind,
  title,
  unit,
  series,
});

const CASES: Record<string, Series> = {
  ordinary: [{ label: 'this week', points: points(1, 5, 3) }],
  'no series': [],
  'no points': [{ label: 'empty', points: [] }],
  'one point': [{ label: 'a', points: points(7) }],
  'all equal': [{ label: 'a', points: points(4, 4, 4) }],
  'all zero': [{ label: 'a', points: points(0, 0, 0) }],
  negative: [{ label: 'a', points: points(-9, -3, -6) }],
  'one negative point': [{ label: 'a', points: points(-9) }],
  'around zero': [{ label: 'a', points: points(-5, 0, 5) }],
  'very large and small': [{ label: 'a', points: points(1e15, 1e-9) }],
  gaps: [
    { label: 'a', points: [{ x: 'Dec 1', y: 1 }, { x: 'Dec 4', y: 2 }] },
    { label: 'b', points: [{ x: 'Dec 2', y: 3 }] },
    { label: 'c', points: [] },
  ],
  'not finite': [{ label: 'a', points: points(1, NaN, Infinity, -Infinity, 2) }],
};

function expectPng(png: Buffer) {
  expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  expect(width).toBeGreaterThan(0);
  expect(width).toBeLessThanOrEqual(2000);
  expect(height).toBeGreaterThan(0);
  expect(height).toBeLessThanOrEqual(2000);
  expect(png.length).toBeLessThan(2_000_000);
}

function expectClean(svg: string) {
  expect(svg).toMatch(/^<svg[\s>]/);
  expect(svg).not.toMatch(/NaN|Infinity|undefined|\[object/);
  expect(() => new Resvg(svg)).not.toThrow(); // well-formed
}

describe.each(KINDS)('%s chart', (kind) => {
  it.each(Object.keys(CASES))('renders %s', (name) => {
    const chart = spec(kind, CASES[name]!);
    expectClean(renderChartSvg(chart));
    expectPng(renderPng(chart));
  });

  it('refers to nothing outside itself', () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    const chart = spec(kind, CASES.ordinary!);
    const svg = renderChartSvg(chart);
    expect(svg).not.toMatch(/<(script|image|foreignObject|iframe|use\s[^>]*http)|<!(DOCTYPE|ENTITY)|@import/i);
    expect(svg).not.toMatch(/(href|src)\s*=\s*["'](?!#)/i);
    expect(svg).not.toMatch(/url\(\s*["']?(?!#)/i);
    renderPng(chart);
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRestore();
  });

  it('escapes every label', () => {
    const bad = `<script>alert(1)</script>"'><image href="http://evil.test/x.png"/>&]]>\u0000\u0001`;
    const chart = spec(kind, [{ label: bad, points: [{ x: bad, y: 1 }, { x: 'b', y: 2 }] }], bad, bad);
    const svg = renderChartSvg(chart);
    expect(svg).not.toMatch(/<script|<image/i);
    expectClean(svg);
    expectPng(renderPng(chart));
  });

  it('limits what it draws', () => {
    const long = 'x'.repeat(200_000);
    const many = Array.from({ length: 20_000 }, (_, i) => ({ x: `p${i}`, y: i % 100 }));
    for (const chart of [
      spec(kind, [{ label: 'a', points: many }]),
      spec(kind, Array.from({ length: 500 }, (_, i) => ({ label: `s${i}`, points: points(1, 2) }))),
      spec(kind, [{ label: long, points: [{ x: long, y: 1 }] }], long, long),
    ]) {
      const svg = renderChartSvg(chart);
      expect(svg.length).toBeLessThan(500_000);
      expectClean(svg);
      expectPng(renderPng(chart));
    }
  });
});

const rects = (svg: string) => [...svg.matchAll(/<rect x="([\d.]+)" y="[\d.]+" width="[\d.]+" height/g)];
const texts = (svg: string) => [...svg.matchAll(/>([^<]*)<\/text>/g)].map((m) => m[1]!);

describe('readability', () => {
  it('shortens large axis values instead of cutting them', () => {
    const svg = renderChartSvg(spec('line', [{ label: 'a', points: points(1.25e9, 2.5e9) }], 'Revenue', 'currency:IDR'));
    const ticks = texts(svg).filter((t) => t.startsWith('IDR'));
    expect(ticks).toHaveLength(5);
    expect(new Set(ticks).size).toBe(5);
    for (const tick of ticks) expect(tick).toMatch(/^IDR\D[\d.]+B$/);
  });

  it('keeps histogram buckets with the same label apart', () => {
    const same = [3, 5, 2, 4].map((y, i) => ({ x: i < 2 ? '100 ms' : `10${i} ms`, y }));
    const svg = renderChartSvg(spec('histogram', [{ label: 'a', points: same }]));
    const bars = rects(svg).slice(-4).map((m) => m[1]);
    expect(new Set(bars).size).toBe(4);
    expect(texts(svg)).toContain('103 ms');
  });

  it('keeps long names apart in the legend', () => {
    const names = ['Checkout latency for Europe', 'Checkout latency for Asia'];
    const svg = renderChartSvg(spec('line', names.map((label) => ({ label, points: points(1, 2) }))));
    for (const name of names) expect(texts(svg)).toContain(name);
  });

  it('puts the previous period first even when the first series lacks it', () => {
    const now = { x: 'last 7d', y: 2 };
    const svg = renderChartSvg(
      spec('bar', [
        { label: 'a', points: [now] },
        { label: 'b', points: [{ x: 'previous last 7d', y: 1 }, now] },
      ]),
    );
    expect(texts(svg).slice(-2)).toEqual(['previous last 7d', 'last 7d']);
  });
});

describe('fonts', () => {
  it('bundles a font and its licence', () => {
    const files = readdirSync(new URL('../../src/ask/fonts/', import.meta.url));
    expect(files.some((f) => /\.(ttf|otf)$/i.test(f))).toBe(true);
    expect(files.some((f) => /licen[cs]e|ofl|copying/i.test(f))).toBe(true);
  });

  it('draws the title', () => {
    const a = renderPng(spec('line', CASES.ordinary!, 'Signups'));
    const b = renderPng(spec('line', CASES.ordinary!, 'Latency of the API'));
    expect(a.equals(b)).toBe(false);
  });
});
