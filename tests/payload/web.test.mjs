import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildWeb } from '../../packaging/build-web.mjs'

test('publishes real static assets and native archive, leaving entry/config/API routes to Huly', async t => {
  const root = await mkdtemp(join(tmpdir(), 'huly-web-test-'))
  t.after(() => rm(root, {recursive:true,force:true}))
  const dist = join(root,'dist'), archive = join(root,'archive'), build = join(root,'build')
  await mkdir(join(dist,'fonts'),{recursive:true})
  await mkdir(archive)
  await writeFile(join(archive,'revision'),'test-1\n')
  await writeFile(join(archive,'test-1.tgz'),'native')
  for (const name of ['bundle.js','bundle.js.gz','bundle.js.map','index.html','config.json','config-huly.json','branding.json','report.html','fonts/a.woff2'])
    await writeFile(join(dist,name), name)
  const web = await buildWeb(dist,archive,build)
  assert.deepEqual((await readdir(web)).sort(), ['bundle.js','fonts','huly-native'])
  assert.equal(await readFile(join(web,'fonts/a.woff2'),'utf8'),'fonts/a.woff2')
  assert.equal(await readFile(join(web,'huly-native/test-1.tgz'),'utf8'),'native')
  await rm(join(dist,'bundle.js')); await writeFile(join(dist,'other.js'),'new')
  await buildWeb(dist,archive,build)
  assert.deepEqual((await readdir(web)).sort(), ['fonts','huly-native','other.js'])
})
