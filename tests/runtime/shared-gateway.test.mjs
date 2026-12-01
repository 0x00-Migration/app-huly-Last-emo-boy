import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { sharedGateway } from '../../runtime/shared-gateway.mjs'

async function profile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'huly-shared-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function startWindow(t, dir, id) {
  const bin = process.env.HULY_TEST_BACKEND || process.execPath
  const child = spawn(bin, [fileURLToPath(new URL('./shared-window.mjs', import.meta.url)), dir, id], { stdio: ['ignore', 'pipe', 'pipe'] })
  const exit = once(child, 'exit')
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exit })
  let stderr = ''
  child.stderr.on('data', line => { stderr += line })
  const [line] = await Promise.race([
    once(createInterface({ input: child.stdout }), 'line'),
    exit.then(() => { throw Error('Window failed: ' + stderr) }),
  ])
  assert.match(line, /^PORT \d+$/)
  return { id, url: 'http://127.0.0.1:' + line.slice(5), exit, child }
}

async function socketOwner(url) {
  const ws = new WebSocket(url.replace('http:', 'ws:') + '/_collaborator/doc?name=a%2Fb')
  try {
    await once(ws, 'open')
    const result = once(ws, 'message')
    ws.send('test data')
    return (await result)[0].data
  } finally { ws.close() }
}

async function events(dir) { return (await readFile(join(dir, 'events'), 'utf8')).trimEnd().split('\n') }

for (const signal of ['SIGTERM', 'SIGKILL']) test('one Huly stack across concurrent windows; ' + signal + ' promotes the survivor', { timeout: 20000 }, async t => {
  const root = await profile(t)
  const dir = process.platform === 'linux' ? join(root, 'long-cli-profile-'.repeat(7)) : root
  await mkdir(dir, { recursive: true })
  const windows = await Promise.all(['a', 'b', 'c'].map(id => startWindow(t, dir, id)))
  const docs = await Promise.all(windows.map(w => fetch(w.url + '/')))
  const leader = docs[0].headers.get('owner')
  assert.ok(windows.some(w => w.id === leader))
  for (const doc of docs) { assert.equal(doc.status, 200); assert.equal(doc.headers.get('owner'), leader); await doc.text() }
  assert.deepEqual(await events(dir), ['start:' + leader])
  assert.equal((await stat(join(dir, 'gateway/g.sock'))).mode & 0o777, 0o600)
  const [first, second] = windows.filter(w => w.id !== leader)
  const body = await fetch(first.url + '/_accounts/object?x=%2F', { method: 'POST', body: 'kept across windows' })
  assert.equal(await body.text(), 'kept across windows')
  assert.equal(body.headers.get('route'), '/object?x=%2F')
  assert.equal(body.headers.getSetCookie().length, 2)
  assert.equal(await socketOwner(second.url), leader)

  // Closing a follower cannot clean up the live owner's path or services.
  first.child.kill('SIGTERM')
  assert.deepEqual(await first.exit, [0, null])
  assert.equal(await (await fetch(second.url)).text(), 'kept across windows')
  assert.deepEqual(await events(dir), ['start:' + leader])

  const session = new WebSocket(second.url.replace('http:', 'ws:') + '/_collaborator/doc')
  await once(session, 'open')
  const disconnected = new Promise(resolve => session.addEventListener('close', resolve, { once: true }))
  const owner = windows.find(w => w.id === leader)
  owner.child.kill(signal)
  await Promise.all([owner.exit, disconnected])
  // No HTTP polling needed to elect the new leader: the idle follower notices.
  for (let i = 0; i < 100 && !(await events(dir)).includes('start:' + second.id); i++) await delay(25)
  assert.ok((await events(dir)).includes('start:' + second.id))
  assert.equal(await socketOwner(second.url), second.id)
  const saved = await fetch(second.url)
  assert.equal(saved.headers.get('owner'), second.id)
  assert.equal(await saved.text(), 'kept across windows')
  second.child.kill('SIGTERM')
  assert.deepEqual(await second.exit, [0, null])
  assert.deepEqual(await events(dir), ['start:' + leader, ...(signal === 'SIGTERM' ? ['stopped:' + leader] : []),
    'start:' + second.id, 'stopped:' + second.id])
  await assert.rejects(stat(join(dir, 'gateway/g.sock')), { code: 'ENOENT' })
})

test('a non-socket at the gateway path is reported, not removed', async t => {
  const dir = await profile(t)
  await mkdir(join(dir, 'gateway'))
  const path = join(dir, 'gateway/g.sock')
  await writeFile(path, 'preserve')
  const failure = Promise.withResolvers()
  const app = await sharedGateway(dir, () => { throw Error('unexpected owner') }, failure.resolve)
  assert.match((await failure.promise).message, /not a socket/)
  await app.stop()
  assert.equal(await readFile(path, 'utf8'), 'preserve')
})

test('an already-live listener cannot be unlinked by a new lock owner', async t => {
  const dir = await profile(t)
  await mkdir(join(dir, 'gateway'))
  const path = join(dir, 'gateway/g.sock')
  const existing = createServer(socket => socket.end())
  existing.listen(path)
  await once(existing, 'listening')
  t.after(() => existing.close())
  const original = await stat(path)
  const failure = Promise.withResolvers()
  const app = await sharedGateway(dir, () => { throw Error('unexpected owner') }, failure.resolve)
  assert.match((await failure.promise).message, /already in use/)
  await app.stop()
  assert.equal((await stat(path)).ino, original.ino)
})
