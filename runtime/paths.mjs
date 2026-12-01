import { mkdir, statfs } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

const TMPFS = 0x01021994
const RAMFS = 0x858458f6
const volatile = type => [TMPFS, RAMFS].includes(Number(type) >>> 0)

// The CLI gives the backend a persistent ACDE_APP_DATA. In a managed Dopame OS
// session that path sits in a private tmpfs HOME, with only its origin storage
// and cache mounted from disk. Keep database files away from browser storage.
export async function applicationPaths(env = process.env, inspect = statfs) {
  const declared = env.ACDE_APP_DATA
  if (!declared || !isAbsolute(declared)) throw new Error('Launch Huly from Dopame with an application data directory.')
  await mkdir(declared, { recursive: true, mode: 0o700 })
  if (!volatile((await inspect(declared)).type)) return { dataDir: declared, cacheDir: declared }
  if (!env.HOME || !isAbsolute(env.HOME)) throw new Error('Dopame did not provide a private home for Huly.')
  const storage = join(env.XDG_DATA_HOME || join(env.HOME, '.local', 'share'), 'acde', 'storage', 'app-huly')
  const cache = join(env.XDG_CACHE_HOME || join(env.HOME, '.cache'), 'acde', 'apps', 'huly')
  for (const dir of [storage, cache]) {
    const durable = await inspect(dir).then(fs => !volatile(fs.type), error => {
      if (error.code === 'ENOENT') return false
      throw error
    })
    if (!durable) throw new Error('Huly needs its private disk-backed storage and cache mounts. Missing mount: ' + dir)
  }
  const dataDir = join(storage, 'huly-services')
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  return { dataDir, cacheDir: cache }
}
