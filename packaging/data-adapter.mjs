// Huly's PostgreSQL workspace tables live in public. PostgreSQL's catalog also exposes
// private schemas (e.g. communication._migrations), whose names can mask a missing table.
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
const oldSQL = "FROM information_schema.tables\n    WHERE table_schema NOT IN ('pg_catalog', 'information_schema')\n    AND table_name NOT LIKE 'pg_%'"
const newSQL = "FROM information_schema.tables\n    WHERE table_schema = 'public'\n    AND table_name NOT LIKE 'pg_%'"
for (const service of ['account', 'workspace', 'transactor', 'fulltext', 'collaborator']) {
  const path = join(process.argv[2], 'huly', 'services', service, 'bundle.js')
  const text = await readFile(path, 'utf8')
  if (text.split(oldSQL).length === 2 && !text.includes(newSQL)) {
    await writeFile(path, text.replace(oldSQL, newSQL))
  } else if (text.split(newSQL).length !== 2 || text.includes(oldSQL)) {
    throw new Error('Huly v0.7.426 PostgreSQL table discovery not found exactly once in ' + service)
  }
}
