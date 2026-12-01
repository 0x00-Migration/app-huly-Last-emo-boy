// Keep Unix permissions and symlinks intact even when the outer CI artifact is a ZIP.
import { execFileSync } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { c as pack } from 'tar'

const stage = resolve(process.argv[2])
const provenance = JSON.parse(await readFile(join(stage, 'huly/provenance.json'), 'utf8'))
const launch = JSON.parse(await readFile(join(stage, 'huly/launch.json'), 'utf8'))
for (const service of Object.keys(provenance.images)) {
  if (!launch[service]) throw new Error('Missing packaged Huly service: ' + service)
  await access(join(stage, launch[service].command), constants.X_OK)
  await access(join(stage, launch[service].cwd))
}
for (const binary of ['data/postgres/bin/postgres', 'data/postgres/bin/initdb', 'data/minio/minio']) {
  await access(join(stage, binary), constants.X_OK)
}

const git = (...args) => execFileSync('git', args, {encoding:'utf8'}).trim()
const commit = git('rev-parse', 'HEAD')
const dirty = git('status', '--porcelain', '--untracked-files=normal') !== ''
const revision = 'linux-x64-' + commit + (dirty ? '-dev-' + Date.now() : '')
const native = resolve('.huly-build/archive')
await mkdir(native, {recursive:true})
const pending = await mkdtemp(join(native, '.build-'))
try {
  const name = revision + '.tgz'
  await pack({
    cwd: stage, file: join(pending, name), gzip: { level: 1 }, portable: true,
    mtime: new Date(Number(git('show', '-s', '--format=%ct', 'HEAD')) * 1000),
  }, ['huly', 'data'])
  await writeFile(join(pending, 'revision'), revision + '\n')
  await rename(join(pending, name), join(native, name))
  await rename(join(pending, 'revision'), join(native, 'revision'))
  for (const previous of await readdir(native)) {
    if (previous !== name && /^linux-x64-[a-z0-9.-]+\.tgz$/.test(previous)) await rm(join(native, previous))
  }
  console.log('Staged native Huly archive: ' + name)
} finally {
  await rm(pending, {recursive:true, force:true})
}
