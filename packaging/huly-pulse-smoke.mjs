// Exercise the same authenticated websocket route used by the Huly client.
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export async function verifyPulse(stage, launch) {
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = listener.address().port
  await new Promise((resolve, reject) => listener.close(e => e ? reject(e) : resolve()))
  const secret = randomBytes(32).toString('hex')
  const child = spawn(join(stage, launch.command), launch.args, {
    cwd: join(stage, launch.cwd), stdio: ['ignore', 'ignore', 'inherit'],
    env: { HULY_BIND_HOST: '127.0.0.1', HULY_BIND_PORT: String(port), HULY_BACKEND: 'memory', HULY_TOKEN_SECRET: secret }
  })
  const exited = once(child, 'exit')
  let ws
  try {
    const signal = AbortSignal.timeout(12000)
    let stats
    while (!signal.aborted) {
      if (child.exitCode !== null || child.signalCode) throw Error('HulyPulse exited during startup')
      try { stats = await (await fetch(`http://127.0.0.1:${port}/status`, {signal})).json(); break }
      catch (e) {
        if (e.cause?.code !== 'ECONNREFUSED') throw e
        await delay(60)
      }
    }
    signal.throwIfAborted()
    assert.equal(stats.status, 'OK'); assert.equal(stats.version, '0.4.2'); assert.equal(stats.backend, 'memory')
    const b64 = x => Buffer.from(JSON.stringify(x)).toString('base64url')
    const body = b64({alg:'HS256',typ:'JWT'}) + '.' + b64({account:randomUUID(),workspace:randomUUID()})
    const token = body + '.' + createHmac('sha256',secret).update(body).digest('base64url')
    ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`)
    await once(ws, 'open', {signal})
    const ack = once(ws, 'message', {signal})
    ws.send(JSON.stringify({type:'info',correlation:'presence-smoke'}))
    const [event] = await ack
    const response = JSON.parse(event.data)
    assert.equal(response.correlation,'presence-smoke')
    assert.equal(response.result.status,'OK'); assert.ok(response.result.websockets >= 1)
  } finally {
    if (ws?.readyState === WebSocket.OPEN) ws.close()
    child.kill('SIGTERM'); await exited
  }
}
