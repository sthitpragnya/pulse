import type { PointerEvent, ReactNode } from 'react';
import { useWidth } from '../hooks.ts';
import { Table } from './Table.tsx';

/** In this order, never repeated: told apart with every kind of colour vision, and 3:1 against white. Ask charts at most five. */
export const COLORS = ['#7a3b96', '#c9702a', '#2f7fd1', '#b03a6a', '#4f8a1e'];

/** The lowest and highest value a line chart shows: round, with a little room, and not below 0 for values that never are. */
export function axis(values: number[]): [number, number] {
  const [min, max] = [Math.min(...values), Math.max(...values)];
  const size = max - min || Math.abs(max) || 1;
  const step = 10 ** Math.floor(Math.log10(size));
  const low = Number((Math.floor((max === min ? min - size / 2 : min) / step) * step).toPrecision(12));
  return [min >= 0 ? Math.max(0, low) : low, max + size * 0.08];
}

type Lines = {
  label: string;
  /** Where each reading stands, from 0 to 1, in order. */
  xs: number[];
  series: (number | undefined)[][];
  /** Early figures, by index (R88): drawn hollow. */
  early?: boolean[];
  /** Alert lines. */
  marks?: { at: number; text: string }[];
  ends: [string, string];
  picked: number | undefined;
  onPick: (index: number | undefined) => void;
};
const TOP = 12;
const BOTTOM = 270;
export function LineChart({ label, xs, series, early = [], marks = [], ends, picked, onPick }: Lines) {
  const [box, width] = useWidth();
  const [left, right] = width < 600 ? [8, width - 8] : [40, width - 10];
  const [low, high] = axis([...series.flat().filter((v) => v !== undefined), ...marks.map((m) => m.at)]);
  const px = (at: number) => left + at * (right - left);
  const py = (v: number) => BOTTOM - ((v - low) / (high - low)) * (BOTTOM - TOP);
  const pick = (e: PointerEvent<SVGSVGElement>) => {
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left;
    const far = xs.map((at) => Math.abs(px(at) - x));
    onPick(far.indexOf(Math.min(...far)));
  };
  // From the top down a label makes room for the one above it, then back up from the axis.
  const lines = marks.map((m) => ({ ...m, y: py(m.at) })).sort((a, b) => a.y - b.y);
  const labels = lines.map(({ y }) => (y > BOTTOM - 24 ? y - 8 : y + 20));
  for (let i = 1; i < labels.length; i++) labels[i] = Math.max(labels[i]!, labels[i - 1]! + 18);
  for (let i = labels.length - 1, floor = BOTTOM - 8; i >= 0; floor = labels[i]! - 18, i--) labels[i] = Math.min(labels[i]!, floor);
  return (
    <div ref={box} className="lines">
      <svg role="img" aria-label={label} onPointerDown={pick} onPointerMove={pick} onPointerLeave={(e) => e.pointerType === 'mouse' && onPick(undefined)}>
        {width > 0 && (
          <>
            {lines.map(({ text, y }) => (
              <line key={text} x1={left} x2={right} y1={y} y2={y} stroke="var(--red)" strokeWidth="1.5" strokeDasharray="6 5" />
            ))}
            <line x1={left} x2={right} y1={BOTTOM} y2={BOTTOM} stroke="var(--line)" />
            {series.map((ys, i) => (
              <polyline
                key={i}
                points={ys.flatMap((y, k) => (y === undefined ? [] : `${px(xs[k]!)},${py(y)}`)).join(' ')}
                fill="none" stroke={COLORS[i]} strokeWidth="2.5" strokeLinejoin="round"
              />
            ))}
            {series.map((ys, i) => ys.map((y, k) => early[k] && y !== undefined && (
              <circle key={`${i} ${k}`} className="early" cx={px(xs[k]!)} cy={py(y)} r="4" fill="#fff" stroke={COLORS[i]} strokeWidth="2" />
            )))}
            {/* Over the lines, with a white edge, since a moved label can lie on one. */}
            {lines.map(({ text }, i) => (
              <text key={text} x={left + 4} y={labels[i]} fill="var(--red)" stroke="#fff" strokeWidth="4" paintOrder="stroke">{text}</text>
            ))}
            {picked !== undefined && series.map((ys, i) => ys[picked] !== undefined && (
              <circle key={i} cx={px(xs[picked]!)} cy={py(ys[picked])} r="6" {...(early[picked] ? { fill: '#fff', stroke: COLORS[i] } : { fill: COLORS[i], stroke: '#fff' })} strokeWidth="2" />
            ))}
            <text x={left} y="292" fill="var(--mut)">{ends[0]}</text>
            <text x={right} y="292" fill="var(--mut)" textAnchor="end">{ends[1]}</text>
          </>
        )}
      </svg>
    </div>
  );
}

type Bars = {
  names: string[];
  series: (number | undefined)[][];
  /** What to read out for one name. */
  read: (index: number) => string;
  onPick: (index: number) => void;
};
export function BarChart({ names, series, read, onPick }: Bars) {
  const values = series.flat().filter((v) => v !== undefined);
  const low = Math.min(0, ...values);
  const size = Math.max(0, ...values) - low || 1;
  const px = (v: number) => (v / size) * 200;
  const ends = names.length > 7 ? [names[0]!, names.at(-1)!] : names;
  return (
    <div>
      <div className="bars">
        {names.map((_, k) => (
          <button key={k} type="button" aria-label={read(k)} onPointerEnter={() => onPick(k)} onFocus={() => onPick(k)} onClick={() => onPick(k)}>
            {series.map((ys, i) => {
              const y = ys[k];
              return y !== undefined && (
                <i key={i} style={{ height: px(Math.abs(y)), marginBottom: px(Math.min(y, 0) - low), background: COLORS[i] }} />
              );
            })}
          </button>
        ))}
      </div>
      <div className={ends === names ? 'days' : 'days ends'} aria-hidden="true">{ends.map((name, i) => <span key={i}>{name}</span>)}</div>
    </div>
  );
}

/** The last readings as a small line, for people who see it: the numbers are beside it or on the metric's page. */
export function Spark({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const [min, max] = [Math.min(...values), Math.max(...values)];
  const at = (v: number, i: number) => [3 + (i * 144) / (values.length - 1), max > min ? 32 - ((v - min) / (max - min)) * 28 : 18] as const;
  const [cx, cy] = at(values.at(-1)!, values.length - 1);
  return (
    <svg width="150" height="36" viewBox="0 0 150 36" aria-hidden="true">
      <polyline points={values.map((v, i) => at(v, i).join()).join(' ')} fill="none" stroke={COLORS[0]} strokeWidth="2" strokeLinejoin="round" />
      <circle cx={cx} cy={cy} r="3" fill={COLORS[0]} />
    </svg>
  );
}

/** The chart's numbers as a table, for whoever cannot see or point at it. */
export const Numbers = ({ columns, rows }: { columns: string[]; rows: { key: string; cells: ReactNode[] }[] }) => (
  <details>
    <summary>Show the numbers</summary>
    {rows.length ? (
      <Table keep columns={columns.map((name) => [name, 100 / columns.length])} rows={rows} />
    ) : (
      <p>There are none in this time.</p>
    )}
  </details>
);
