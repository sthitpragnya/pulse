import { ownerQuery } from './db.ts';

export type OrgTable = { name: string; key: 'org_id' | 'id' };

/** Every table holding tenant data, read from the catalog so that later tables are covered too. */
export async function orgTables(ownerUrl: string): Promise<OrgTable[]> {
  const { rows } = await ownerQuery(
    ownerUrl,
    `SELECT format('%I.%I', n.nspname, c.relname) AS name, a.attname AS key
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_attribute a ON a.attrelid = c.oid AND NOT a.attisdropped
       AND a.attname = CASE WHEN c.relname = 'orgs' THEN 'id' ELSE 'org_id' END
     WHERE c.relkind IN ('r','p') AND n.nspname NOT IN ('pg_catalog','information_schema')
     ORDER BY 1`,
  );
  return rows as OrgTable[];
}

export const shortName = (t: OrgTable) => t.name.split('.')[1]!.replaceAll('"', '');
