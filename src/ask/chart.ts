// Charts are drawn here from tool output; every string in a spec is text written by people and is escaped.
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import type { ChartSpec, RenderPng } from '../contracts/ask.ts';
import { formatValue } from '../metrics/format.ts';

const FONT = 'Liberation Sans';
const FONT_FILE = fileURLToPath(new URL('./fonts/LiberationSans-Regular.ttf', import.meta.url));
const W = 800;
const H = 450;
const LEFT = 90;
const RIGHT = 780;
const TOP = 70;
const BOTTOM = 400;
const COLORS = ['#2563eb', '#d97706', '#059669', '#dc2626', '#7c3aed', '#4b5563'];
const MAX_POINTS = 200;

/** Cut to length, drop what XML cannot hold, escape. */
function esc(value: string, max: number): string {
  const cut = value.length > max ? `${value.slice(0, max - 1)}…` : value;
  return cut
    .toWellFormed()
    .replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** At most `max` items, evenly spaced, keeping the first and last. */
export function thin<T>(items: T[], max = MAX_POINTS): T[] {
  // shortcut: a spike between two kept points is lost; bucket by min and max if that matters.
  if (items.length <= max) return items;
  return Array.from({ length: max }, (_, i) => items[Math.round((i * (items.length - 1)) / (max - 1))]!);
}

function label(value: number, unit: string): string {
  try {
    return formatValue(value, unit);
  } catch {
    return formatValue(value, 'count'); // an unknown currency code
  }
}

const text = (x: number, y: number, body: string, anchor = 'start', size = 12) =>
  `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-size="${size}" text-anchor="${anchor}" fill="#111827">${body}</text>`;

export function renderChartSvg(spec: ChartSpec): string {
  const series = spec.series
    .slice(0, COLORS.length)
    .map((s) => ({ label: s.label, points: thin(s.points.filter((p) => Number.isFinite(p.y))) }));
  let xs = [...new Set(series.flatMap((s) => s.points.map((p) => p.x)))];
  // Dates from the tools sort as text; series with gaps would otherwise come out of order.
  if (spec.kind === 'line' && xs.every((x) => /^\d{4}-/.test(x))) xs.sort();
  const at = new Map(xs.map((x, i) => [x, i]));
  const ys = series.flatMap((s) => s.points.map((p) => p.y));

  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${FONT}">`,
    `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
    text(20, 28, esc(spec.title, 70), 'start', 18),
  ];
  series.forEach((s, i) => {
    const x = 20 + i * 128;
    out.push(`<rect x="${x}" y="40" width="10" height="10" fill="${COLORS[i]}"/>`, text(x + 14, 50, esc(s.label, 18)));
  });

  if (!ys.length) out.push(text(W / 2, H / 2, 'No data', 'middle', 16));
  else {
    // Work in fractions of the largest size, so huge values cannot overflow to Infinity.
    const scale = ys.reduce((m, y) => Math.max(m, Math.abs(y)), 0) || 1;
    let lo = ys.reduce((m, y) => Math.min(m, y / scale), Infinity);
    let hi = ys.reduce((m, y) => Math.max(m, y / scale), -Infinity);
    if (spec.kind !== 'line') [lo, hi] = [Math.min(lo, 0), Math.max(hi, 0)];
    if (hi === lo) [lo, hi] = [lo - 0.5, hi + 0.5];
    const py = (v: number) => BOTTOM - ((v / scale - lo) / (hi - lo)) * (BOTTOM - TOP);
    const slot = (RIGHT - LEFT) / xs.length;
    const px = (x: string) => LEFT + slot * (at.get(x)! + 0.5);

    for (let i = 0; i <= 4; i++) {
      const v = (lo + ((hi - lo) * i) / 4) * scale;
      const y = BOTTOM - ((BOTTOM - TOP) * i) / 4;
      out.push(`<line x1="${LEFT}" y1="${y}" x2="${RIGHT}" y2="${y}" stroke="#e5e7eb"/>`);
      out.push(text(LEFT - 8, y + 4, esc(label(v, spec.kind === 'histogram' ? 'count' : spec.unit), 14), 'end'));
    }
    series.forEach((s, i) => {
      const color = COLORS[i]!;
      if (spec.kind === 'line') {
        const points = s.points.map((p) => `${px(p.x).toFixed(1)},${py(p.y).toFixed(1)}`);
        out.push(`<polyline points="${points.join(' ')}" fill="none" stroke="${color}" stroke-width="2"/>`);
        if (s.points.length <= 40) {
          for (const point of points) {
            const [cx, cy] = point.split(',');
            out.push(`<circle cx="${cx}" cy="${cy}" r="3" fill="${color}"/>`);
          }
        }
      } else {
        const width = (slot * 0.8) / series.length;
        for (const p of s.points) {
          const x = px(p.x) - slot * 0.4 + width * i;
          const [top, bottom] = [Math.min(py(p.y), py(0)), Math.max(py(p.y), py(0))];
          out.push(
            `<rect x="${x.toFixed(1)}" y="${top.toFixed(1)}" width="${width.toFixed(1)}" height="${(bottom - top).toFixed(1)}" fill="${color}"/>`,
          );
        }
      }
    });
    const shown = spec.kind !== 'line' && xs.length <= 6 ? xs : [...new Set([xs[0]!, xs.at(-1)!])];
    for (const x of shown) {
      const only = shown.length === 2 && spec.kind === 'line';
      const anchor = only ? (x === xs[0] ? 'start' : 'end') : 'middle';
      out.push(text(only ? (x === xs[0] ? LEFT : RIGHT) : px(x), BOTTOM + 20, esc(x, 20), anchor));
    }
  }
  out.push('</svg>');
  return out.join('');
}

export const renderPng: RenderPng = (spec) =>
  new Resvg(renderChartSvg(spec), {
    font: { fontFiles: [FONT_FILE], loadSystemFonts: false, defaultFontFamily: FONT },
  })
    .render()
    .asPng();
