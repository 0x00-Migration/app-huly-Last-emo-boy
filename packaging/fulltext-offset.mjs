// A desktop indexer can start after the first workspace transaction. A new consumer
// group must read the backlog; Kafka continues using committed offsets on later starts.
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const file = join(process.argv[2], 'huly/services/fulltext/bundle.js')
const source = await readFile(file, 'utf8')
const original = 'fromBeginning: this.options?.fromBegining\n'
const replacement = 'fromBeginning: this.options?.fromBegining ?? true\n'
if (source.split(original).length === 2 && !source.includes(replacement)) {
  await writeFile(file, source.replace(original, replacement))
} else if (source.split(replacement).length !== 2 || source.includes(original)) {
  throw new Error('Huly v0.7.426 fulltext Kafka subscription not found exactly once')
}
