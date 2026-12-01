// The backend is installed at <package>/backend/server.js and public files at <package>/web.
import { mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { x as extract } from 'tar'

const inside = (path) => !posix.isAbsolute(path) && !['..', '.'].includes(posix.normalize(path)) && !posix.normalize(path).startsWith('../')

export async function unpackPackagedPayload(nativeDir, dataDir) {
  // This ID is emitted by our build, never supplied by the web UI.
  const revision = (await readFile(join(nativeDir, 'revision'), 'utf8')).trim()
  if (!/^[a-z0-9][a-z0-9.-]{0,95}$/.test(revision)) throw new Error('Invalid packaged Huly revision')
  const cache = join(dataDir, 'runtime-payloads')
  const destination = join(cache, revision)
  try {
    if ((await stat(destination)).isDirectory()) return destination
    throw new Error('Installed Huly payload is not a directory')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  await mkdir(cache, { recursive: true, mode: 0o700 })
  const pending = await mkdtemp(join(cache, '.install-'))
  try {
    let rejected
    await extract({
      cwd: pending, file: join(nativeDir, revision + '.tgz'),
      strict: true, preserveOwner: false, preservePaths: false,
      filter(name, entry) {
        const target = entry.type === 'SymbolicLink' ? posix.join(posix.dirname(name), entry.linkpath)
          : entry.type === 'Link' ? entry.linkpath : name
        const allowedType = ['File', 'OldFile', 'ContiguousFile', 'Directory', 'SymbolicLink', 'Link'].includes(entry.type)
        if (allowedType && inside(name) && inside(target) && !(entry.linkpath && posix.isAbsolute(entry.linkpath))) return true
        rejected = name
        return false
      },
    })
    if (rejected) throw new Error('Unsafe entry in the packaged Huly runtime: ' + rejected)
    try {
      await rename(pending, destination)
    } catch (error) {
      // A second local startup may have published this same complete revision first.
      if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error
    }
    return destination
  } finally {
    await rm(pending, { recursive: true, force: true })
  }
}

export async function ensurePayload({ dataDir }) {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error('This Huly package needs Dopame on x86-64 Linux.')
  }
  if (!dataDir || !isAbsolute(dataDir)) throw new Error('Dopame did not provide an absolute application data directory.')
  const nativeDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'huly-native')
  return unpackPackagedPayload(nativeDir, dataDir)
}
