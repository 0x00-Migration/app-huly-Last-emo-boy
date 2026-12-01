import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { createGateway, route } from '../../gateway/proxy.mjs'

async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return 'http://127.0.0.1:' + server.address().port
}

test('Huly ingress retains query strings, encoded names and legacy transactor token routes', () => {
  for (const [url, service, path] of [
    ['/_accounts?next=%2Fworkbench', 'account', '/?next=%2Fworkbench'],
    ['/_transactor/abc%2Fdef?q=x', 'transactor', '/abc%2Fdef?q=x'],
    ['/eyJhbGciOiJIUzI1NiJ9.x', 'transactor', '/eyJhbGciOiJIUzI1NiJ9.x'],
    ['/_collaborator/notes?id=42', 'collaborator', '/notes?id=42'],
    ['/_pulse?token=session', 'pulse', '/ws?token=session'], ['/_pulse/status', 'front', '/_pulse/status'],
    ['/_stats', 'stats', '/'], ['/_rekoni/read', 'rekoni', '/read'], ['/_kvs/key', 'kvs', '/key'],
    ['/_accounts-other', 'front', '/_accounts-other'], ['/files/x.png', 'front', '/files/x.png'],
  ]) assert.deepEqual(route(url), { service, path })
})

test('account request body, cookies, virtual host and two response cookies survive the gateway', async t => {
  let received
  const target = await listen(t, createServer(async (req, res) => {
    const parts = []
    for await (const part of req) parts.push(part)
    received = [req.url, req.headers.host, req.headers.cookie, Buffer.concat(parts).toString()]
    res.writeHead(201, { 'Set-Cookie': ['one=1; Path=/', 'two=2; Path=/'], 'Content-Type': 'application/json' })
    res.end('{"created":true}')
  }))
  const host = await listen(t, createGateway(() => ({ phase: 'ready', services: { account: target } }), 'http://acde.local'))
  const res = await fetch(host + '/_accounts/?w=foo', { method: 'POST', headers: { Cookie: 'session=example' }, body: 'body' })
  assert.equal(res.status, 201)
  assert.deepEqual(received, ['/?w=foo', 'acde.local', 'session=example', 'body'])
  assert.deepEqual(res.headers.getSetCookie(), ['one=1; Path=/', 'two=2; Path=/'])
  assert.deepEqual(await res.json(), { created: true })
})

for (const transport of ['tcp', 'private socket']) test('collaboration HTTP and WebSocket over ' + transport, {timeout:5000}, async t => {
  const service = createServer((req, res) => res.end(req.url))
  let received, upgradedPeer
  service.on('upgrade', (req, peer) => {
    upgradedPeer = peer
    received = [req.url, req.headers.host]
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    peer.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    peer.once('data', () => peer.write(Buffer.from([0x81, 2, 0x6f, 0x6b])))
    t.after(() => peer.destroy())
  })
  let upstream = 'http://127.0.0.1:1', serviceSockets
  if (transport === 'tcp') upstream = await listen(t, service)
  else {
    const dir = await mkdtemp(join(tmpdir(), 'huly-gw-')), path = join(dir, 'c.sock')
    service.listen(path)
    await once(service, 'listening')
    t.after(async () => {
      upgradedPeer?.destroy()
      service.closeAllConnections()
      await new Promise(resolve => service.close(resolve))
      await rm(dir, { recursive: true, force: true })
    })
    serviceSockets = { collaborator: path }
  }
  const host = await listen(t, createGateway(() => ({ phase: 'ready', services: { collaborator: upstream }, serviceSockets }), 'http://acde.local'))
  assert.equal(await (await fetch(host + '/_collaborator/status')).text(), '/status')
  const socket = new WebSocket(host.replace('http:', 'ws:') + '/_collaborator/doc?room=1')
  await once(socket, 'open')
  const message = once(socket, 'message')
  socket.send('hello')
  assert.equal((await message)[0].data, 'ok')
  assert.deepEqual(received, ['/doc?room=1', 'acde.local'])
  socket.close()
})

test('first navigation waits for Huly, without reloading the only app window', async t => {
  let state = { phase: 'starting', message: 'Starting the services' }
  const { promise: booted, resolve: ready } = Promise.withResolvers()
  const { promise: waiting, resolve: arrived } = Promise.withResolvers()
  const upstream = await listen(t, createServer((_req, res) => res.end('<title>Real upstream</title>')))
  const host = await listen(t, createGateway(() => { arrived(); return state }, 'http://acde.local', booted))
  const firstNavigation = fetch(host)
  await waiting
  const api = await fetch(host + '/_accounts')
  assert.equal(api.status, 503)
  assert.equal((await api.json()).status, 'starting')
  state = { phase: 'ready', services: { front: upstream } }
  ready()
  const doc = await firstNavigation
  assert.equal(doc.status, 200)
  assert.equal(await doc.text(), '<title>Real upstream</title>')
})

test('failed startup returns a diagnostic on the original navigation', async t => {
  let state = { phase: 'starting', message: 'Starting' }
  const { promise: booted, resolve: ready } = Promise.withResolvers()
  const { promise: waiting, resolve: arrived } = Promise.withResolvers()
  const host = await listen(t, createGateway(() => { arrived(); return state }, 'http://acde.local', booted))
  const initial = fetch(host)
  await waiting
  state = { phase: 'failed', message: 'Redpanda at <localhost> did not answer' }
  ready()
  const unavailable = await initial
  assert.equal(unavailable.status, 503)
  assert.match(await unavailable.text(), /&lt;localhost&gt;/)
})
