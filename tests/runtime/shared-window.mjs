// Subprocess fixture: each window gets its own backend and a distinct upstream.
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { sharedGateway } from '../../runtime/shared-gateway.mjs'
import { createGateway } from '../../gateway/proxy.mjs'

const [dir, label] = process.argv.slice(2)
const log = line => appendFile(join(dir, 'events'), line + ':' + label + '\n')
function owner() {
  const ready = Promise.withResolvers()
  let state = { phase: 'starting', message: 'Fixture is starting' }, upstream
  const sockets = new Set()
  return {
    server: createGateway(() => state, 'http://acde.local', ready.promise),
    async start() {
      await log('start')
      upstream = createServer(async (req, res) => {
        if (req.method === 'POST') {
          const chunks = []
          for await (const chunk of req) chunks.push(chunk)
          await writeFile(join(dir, 'record'), Buffer.concat(chunks))
          res.setHeader('set-cookie', ['h=1; Path=/', 'g=2; Path=/'])
        }
        res.setHeader('owner', label)
        res.setHeader('route', req.url)
        res.end(await readFile(join(dir, 'record')).catch(() => 'empty'))
      })
      upstream.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
      upstream.on('upgrade', (req, socket) => {
        const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n')
        socket.once('data', () => socket.write(Buffer.from([0x81, 1, label.charCodeAt(0)])))
      })
      upstream.listen(0, '127.0.0.1')
      await once(upstream, 'listening')
      const url = 'http://127.0.0.1:' + upstream.address().port
      state = { phase: 'ready', services: { front: url, account: url, collaborator: url } }
      ready.resolve()
    },
    async stop() {
      for (const s of sockets) s.destroy()
      upstream?.close()
      await delay(50)
      await log('stopped')
    },
  }
}

const app = await sharedGateway(dir, owner, err => { console.error(err); process.exitCode = 1 })
app.server.listen(0, '127.0.0.1', () => console.log('PORT ' + app.server.address().port))
process.once('SIGTERM', () => { app.stop().catch(err => { console.error(err); process.exitCode = 1 }) })
