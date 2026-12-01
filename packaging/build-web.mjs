// Huly's APIs and index are dynamic. Let Dopame's file server deliver the unchanged,
// content-named webpack chunks, fonts and images even when many load concurrently.
import { copyFile, cp, link, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function buildWeb(dist, archiveDir, buildDir) {
  await mkdir(buildDir, { recursive: true })
  const tmp = await mkdtemp(join(buildDir, '.web-'))
  const web = join(tmp, 'next')
  try {
    await cp(dist, web, {
      recursive: true,
      filter(path) {
        const name = relative(dist, path)
        if (/\.(gz|map)$/.test(name)) return false
        return !/^(?:index\.html|report\.html|branding\.json|config(?:-[^/]+)?\.json|huly-native(?:\/|$))$/.test(name)
      },
    })
    const revision = (await readFile(join(archiveDir, 'revision'), 'utf8')).trim()
    if (!/^[a-z0-9][a-z0-9.-]{0,95}$/.test(revision)) throw new Error('Invalid native archive revision')
    const native = join(web, 'huly-native')
    await mkdir(native)
    for (const file of [revision + '.tgz', 'revision']) {
      const source = join(archiveDir, file), target = join(native, file)
      try { await link(source, target) }
      catch (error) {
        if (error.code !== 'EXDEV') throw error
        await copyFile(source, target)
      }
    }

    const output = join(buildDir, 'web')
    // This directory contains only generated assets. Build next completely before publishing it.
    await rm(output, { recursive: true, force: true })
    await rename(web, output)
    return output
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (!process.argv[2]) throw new Error('Usage: node packaging/build-web.mjs STAGE [PACKAGED_NATIVE_DIRECTORY]')
  const stage = resolve(process.argv[2])
  const archive = resolve(process.argv[3] ?? '.huly-build/archive')
  console.log('Staged native web assets: ' + await buildWeb(join(stage, 'huly/services/front/dist'), archive, resolve('.huly-build')))
}
