// Tables that exist after every migration in supabase/migrations runs in file order:
// each `create table` adds a name, each `alter table ... rename to` replaces one, each `drop table`
// removes one. Only the public schema (what the REST API can reach): a name with another schema, like
// `dua_adk.owner_usage`, is skipped.
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));

export async function migrationTables() {
  const files = (await readdir(MIGRATIONS)).filter(f => f.endsWith('.sql')).sort();
  if (!files.length) throw new Error('no migrations found');
  const tables = new Set();
  const statement = /create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?(?!if\b)([a-z_][a-z0-9_]*)\b(?!\.)|alter\s+table\s+(?:if\s+exists\s+)?(?:public\.)?(?!if\b)([a-z_][a-z0-9_]*)\b(?!\.)\s+rename\s+to\s+([a-z_][a-z0-9_]*)|drop\s+table\s+(?:if\s+exists\s+)?(?:public\.)?(?!if\b)([a-z_][a-z0-9_]*)\b(?!\.)/gi;
  for (const file of files) {
    const sql = await readFile(MIGRATIONS + file, 'utf8');
    for (const [, created, from, to, dropped] of sql.matchAll(statement)) {
      if (created) { tables.add(created.toLowerCase()); continue; }
      if (dropped) { tables.delete(dropped.toLowerCase()); continue; }
      if (tables.delete(from.toLowerCase())) tables.add(to.toLowerCase());
    }
  }
  return tables;
}
