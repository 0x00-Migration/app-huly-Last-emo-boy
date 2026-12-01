import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applicationPaths } from '../../runtime/paths.mjs'

test('disk-backed standalone acdev keeps both its existing database and payload locations', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'huly-path-'))
  t.after(() => rm(dir, { recursive:true, force:true }))
  assert.deepEqual(await applicationPaths({ ACDE_APP_DATA:dir }, async () => ({type:0xef53})), { dataDir:dir, cacheDir:dir })
})

test('managed desktop puts databases and payload in separate private disk mounts', async t => {
  const home = await mkdtemp(join(tmpdir(), 'huly-managed-'))
  t.after(() => rm(home, { recursive:true, force:true }))
  const declared = join(home, '.local/share/acde/apps/huly')
  const storage = join(home, '.local/share/acde/storage/app-huly')
  const cache = join(home, '.cache/acde/apps/huly')
  for (const dir of [storage, cache]) await mkdir(dir, {recursive:true})
  const env = { HOME:home, ACDE_APP_DATA:declared }
  const result = await applicationPaths(env, async dir => ({type:dir === declared ? 0x01021994 : 0xef53}))
  assert.deepEqual(result, {dataDir:join(storage,'huly-services'),cacheDir:cache})
  await assert.rejects(applicationPaths(env, async () => ({type:0x01021994})), /disk-backed/)
})
