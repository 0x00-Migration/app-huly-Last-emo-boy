// Use the same activation socket as the Dopame gateway. Existing programmatic stacks
// which didn't opt into front activation continue using the loopback TCP origin.
import { request } from 'node:http'
import { connect } from '../../runtime/stack-process.mjs'
import { setTimeout as sleep } from 'node:timers/promises'

export function frontGet(stack, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request(stack.services.front, { path, headers, socketPath:stack.serviceSockets.front, agent:false,
      signal:AbortSignal.timeout(60000) }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('error', reject)
      res.once('end', () => resolve({status:res.statusCode, headers:res.headers, body:Buffer.concat(chunks)}))
    })
    req.once('error',reject)
    req.end()
  })
}


// Check the *real* process port, not the permanent activation socket.
export async function waitForFrontIdle(stack, signal) {
  const deadline = AbortSignal.any([signal,AbortSignal.timeout(20000)])
  const port = Number(new URL(stack.services.front).port)
  for (;;) {
    try { await connect(port, deadline) } catch (error) { if (error.code === 'ECONNREFUSED') return; throw error }
    await sleep(200, undefined, {signal:deadline})
  }
}
