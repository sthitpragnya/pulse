import type { ReactNode } from 'react';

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
export const Two = ({ first, second }: { first: ReactNode; second: ReactNode }) => (
  <>{first}<br /><span className="mut">{second}</span></>
);
