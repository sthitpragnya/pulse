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

const counted = (n: number, unit: string) => (n ? [`${n} ${unit}${n === 1 ? '' : 's'}`] : []);

/** In full: 150 minutes is "2 hours 30 minutes" (R104). Below 2 of the next unit it stays in the smaller one. */
export function duration(minutes: number): string {
  if (minutes < 120) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  const days = minutes < 2880 ? 0 : Math.floor(minutes / 1440);
  const hours = Math.floor((minutes - days * 1440) / 60);
  return [...counted(days, 'day'), ...counted(hours, 'hour'), ...counted(minutes % 60, 'minute')].join(' ');
}

const TICKS = '▁▂▃▄▅▆▇█';

export function sparkline(values: number[]): string {
  const min = values.reduce((a, b) => Math.min(a, b), Infinity);
  const max = values.reduce((a, b) => Math.max(a, b), -Infinity);
  return values.map((v) => TICKS[max > min ? Math.round(((v - min) / (max - min)) * 7) : 3]).join('');
}
