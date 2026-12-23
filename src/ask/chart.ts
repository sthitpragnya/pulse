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

/** A value short enough for an axis: large ones as "IDR 1.25B". */
export function shortValue(value: number, unit: string, digits?: number): string {
  const size = Math.abs(value);
  if (size < 1e5 && !digits) return label(value, unit);
  const options: Intl.NumberFormatOptions = {
    notation: size < 1e5 ? 'standard' : size < 1e18 ? 'compact' : 'scientific',
    maximumSignificantDigits: digits ?? 6, // enough to tell close ticks apart
  };
  const suffix = { ms: ' ms', seconds: ' s', days: ' days' }[unit] ?? '';
  if (unit === 'percent') options.style = 'percent';
  if (/^currency:[A-Z]{3}$/.test(unit)) Object.assign(options, { style: 'currency', currency: unit.slice(9) });
  return new Intl.NumberFormat('en-US', options).format(value) + suffix;
}

/** Histogram edges, with as many digits as it takes for different edges to read differently. */
export function edgeLabels(edges: number[], unit: string): string[] {
  let labels = edges.map((v) => shortValue(v, unit));
  for (let digits = 4; digits <= 15 && new Set(labels).size < new Set(edges).size; digits++) {
    labels = edges.map((v) => shortValue(v, unit, digits));
  }
  return labels;
}

const text = (x: number, y: number, body: string, anchor = 'start', size = 12) =>
  `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-size="${size}" text-anchor="${anchor}" fill="#111827">${body}</text>`;

export function renderChartSvg(spec: ChartSpec): string {
  const series = spec.series
    .slice(0, COLORS.length)
    .map((s) => ({ label: s.label, points: thin(s.points.filter((p) => Number.isFinite(p.y))) }));
  // Histogram buckets are placed by position: close edges can format to the same label.
  const key = (p: { x: string }, i: number): string | number => (spec.kind === 'histogram' ? i : p.x);
  const labels = new Map(series.flatMap((s) => s.points.map((p, i) => [key(p, i), p.x] as const)));
  const keys = [...labels.keys()];
  // Dates from the tools sort as text; series with gaps would otherwise come out of order.
  if (spec.kind === 'line' && keys.every((k) => /^\d{4}-/.test(String(k)))) keys.sort();
  // The earlier period comes first, whichever series has it.
  if (spec.kind === 'bar') keys.sort((a, b) => Number(String(b).startsWith('previous ')) - Number(String(a).startsWith('previous ')));
  const at = new Map(keys.map((k, i) => [k, i]));
  const ys = series.flatMap((s) => s.points.map((p) => p.y));
  const top = Math.max(70, 50 + 16 * series.length); // below the legend

  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${FONT}">`,
    `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
    text(20, 26, esc(spec.title, 90), 'start', 16),
  ];
  series.forEach((s, i) => {
    const y = 38 + i * 16; // one row each, so long names stay apart
    out.push(`<rect x="20" y="${y}" width="10" height="10" fill="${COLORS[i]}"/>`, text(34, y + 9, esc(s.label, 90)));
  });

  if (!ys.length) out.push(text(W / 2, H / 2, 'No data', 'middle', 16));
  else {
    // Work in fractions of the largest size, so huge values cannot overflow to Infinity.
    const scale = ys.reduce((m, y) => Math.max(m, Math.abs(y)), 0) || 1;
    let lo = ys.reduce((m, y) => Math.min(m, y / scale), Infinity);
    let hi = ys.reduce((m, y) => Math.max(m, y / scale), -Infinity);
    if (spec.kind !== 'line') [lo, hi] = [Math.min(lo, 0), Math.max(hi, 0)];
    if (hi === lo) [lo, hi] = [lo - 0.5, hi + 0.5];
    const py = (v: number) => BOTTOM - ((v / scale - lo) / (hi - lo)) * (BOTTOM - top);
    const slot = (RIGHT - LEFT) / keys.length;
    const px = (k: string | number) => LEFT + slot * (at.get(k)! + 0.5);

    for (let i = 0; i <= 4; i++) {
      const v = (lo + ((hi - lo) * i) / 4) * scale;
      const y = BOTTOM - ((BOTTOM - top) * i) / 4;
      out.push(`<line x1="${LEFT}" y1="${y}" x2="${RIGHT}" y2="${y}" stroke="#e5e7eb"/>`);
      out.push(text(LEFT - 8, y + 4, esc(shortValue(v, spec.kind === 'histogram' ? 'count' : spec.unit), 40), 'end'));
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
        s.points.forEach((p, j) => {
          const x = px(key(p, j)) - slot * 0.4 + width * i;
          const [from, to] = [Math.min(py(p.y), py(0)), Math.max(py(p.y), py(0))];
          out.push(
            `<rect x="${x.toFixed(1)}" y="${from.toFixed(1)}" width="${width.toFixed(1)}" height="${(to - from).toFixed(1)}" fill="${color}"/>`,
          );
        });
      }
    });
    const all = spec.kind === 'bar' ? keys.length <= 6 : spec.kind === 'histogram' && keys.length <= 3;
    const shown = all ? keys : [...new Set([keys[0]!, keys.at(-1)!])];
    for (const k of shown) {
      // Two end labels sit against the edges, so they cannot run off the picture.
      const edge = !all && shown.length === 2;
      const first = k === keys[0];
      const x = edge ? (first ? LEFT : RIGHT) : px(k);
      out.push(text(x, BOTTOM + 20, esc(labels.get(k)!, 40), edge ? (first ? 'start' : 'end') : 'middle'));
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
