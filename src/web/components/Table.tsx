import { type ReactNode, useState } from 'react';
import { Field } from './ui.tsx';

type Props = {
  columns: [name: string, width: number][];
  rows: { key: string; cells: ReactNode[] }[];
  /** Stays a table on phones, where others become stacked rows. */
  keep?: boolean;
};
// The roles are written out because the stacked rows are not laid out as a table, and browsers then drop them.
export const Table = ({ columns, rows, keep }: Props) => (
  <table role="table" className={keep ? 't keep' : 't'}>
    <thead role="rowgroup">
      <tr role="row">
        {columns.map(([name, width], i) => <th key={i} role="columnheader" scope="col" style={{ width: `${width}%` }}>{name}</th>)}
      </tr>
    </thead>
    <tbody role="rowgroup">
      {rows.map(({ key, cells: [first, ...rest] }) => (
        <tr key={key} role="row">
          <th role="rowheader" scope="row">{first}</th>
          {rest.map((cell, i) => (
            <td key={i} role="cell" {...(!keep && { 'data-l': columns[i + 1]![0] })}><div>{cell}</div></td>
          ))}
        </tr>
      ))}
    </tbody>
  </table>
);

const SHORT = 20;
const PAGE = 50;
/** A list that can have thousands of rows: it can be searched, and only some rows are drawn at once. */
export function LongTable<T>({ columns, items, row, text, find }: {
  columns: Props['columns']; items: T[]; row: (item: T) => Props['rows'][number]; /** What a search looks in. */ text: (item: T) => string; find: string;
}) {
  const [q, setQ] = useState('');
  const [most, setMost] = useState(PAGE);
  const typed = q.trim().toLowerCase();
  const found = typed ? items.filter((item) => text(item).toLowerCase().includes(typed)) : items;
  return (
    <>
      {(q || items.length > SHORT) && (
        <div className="form"><Field label={find} type="search" value={q} onChange={(e) => { setQ(e.target.value); setMost(PAGE); }} /></div>
      )}
      {(q || found.length > most) && (
        <p role="status" className="mut">{found.length ? `Showing ${Math.min(most, found.length)} of ${found.length}.` : 'Nothing matches.'}</p>
      )}
      {found.length > 0 && <Table columns={columns} rows={found.slice(0, most).map(row)} />}
      {found.length > most && <div><button type="button" className="bt2" onClick={() => setMost(most + PAGE)}>Show more</button></div>}
    </>
  );
}
export const Two = ({ first, second }: { first: ReactNode; second: ReactNode }) => (
  <>{first}<br /><span className="mut">{second}</span></>
);
