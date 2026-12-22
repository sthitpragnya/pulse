const number = (value: number, options: Intl.NumberFormatOptions = {}) =>
  new Intl.NumberFormat('en-US', { signDisplay: 'negative', ...options }).format(value);

/** A percent value is a fraction: 0.0312 is "3.12%". */
export function formatValue(value: number, unit: string): string {
  if (unit.startsWith('currency:')) return number(value, { style: 'currency', currency: unit.slice(9) });
  if (unit === 'percent') return number(value, { style: 'percent', maximumFractionDigits: 2 });
  if (unit === 'ms') return `${number(value, { maximumFractionDigits: 0 })} ms`;
  const n = number(value, { maximumFractionDigits: 2 });
  if (unit === 'seconds') return `${n} s`;
  if (unit === 'days') return `${n} ${n === '1' || n === '-1' ? 'day' : 'days'}`;
  return n;
}

const TICKS = '▁▂▃▄▅▆▇█';

export function sparkline(values: number[]): string {
  const min = values.reduce((a, b) => Math.min(a, b), Infinity);
  const max = values.reduce((a, b) => Math.max(a, b), -Infinity);
  return values.map((v) => TICKS[max > min ? Math.round(((v - min) / (max - min)) * 7) : 3]).join('');
}
