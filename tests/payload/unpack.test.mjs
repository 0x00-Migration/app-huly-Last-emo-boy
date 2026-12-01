import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { c as archive } from 'tar'
import { unpackPackagedPayload } from '../../runtime/payload.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'huly-unpack-test-'))
  t.after(() => rm(root, {recursive:true, force:true}))
  const src = join(root, 'src'), native = join(root, 'native'), data = join(root, 'data')
  await mkdir(join(src, 'data/bin'), {recursive: true})
  await mkdir(native)
  await writeFile(join(native, 'revision'), 'test-1\n')
  return {src, native, data}
}

test('installs one complete runtime, retaining executable modes and internal symlinks', async t => {
  const {src, native, data} = await fixture(t)
  await writeFile(join(src, 'data/bin/engine'), 'program')
  await chmod(join(src, 'data/bin/engine'), 0o755)
  await symlink('engine', join(src, 'data/bin/current'))
  await archive({file:join(native,'test-1.tgz'),cwd:src,gzip:true}, ['data'])
  const paths = await Promise.all([unpackPackagedPayload(native, data), unpackPackagedPayload(native, data)])
  assert.equal(paths[0], paths[1])
  assert.equal((await lstat(join(paths[0], 'data/bin/engine'))).mode & 0o111, 0o111)
  assert.equal(await readlink(join(paths[0], 'data/bin/current')), 'engine')
  assert.equal(await readFile(join(paths[0], 'data/bin/current'), 'utf8'), 'program')
  assert.deepEqual(await readdir(join(data,'runtime-payloads')), ['test-1'])
})

test('does not publish a payload containing escaping symlinks', async t => {
  const {src, native, data} = await fixture(t)
  await symlink('../../../outside', join(src,'data/bin/bad'))
  await archive({file:join(native,'test-1.tgz'),cwd:src,gzip:true}, ['data'])
  await assert.rejects(unpackPackagedPayload(native, data), /Unsafe entry/)
  assert.deepEqual(await readdir(join(data, 'runtime-payloads')), [])
})
