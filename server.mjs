import { createGateway } from './gateway/proxy.mjs'
import { ensurePayload } from './runtime/payload.mjs'
import { applicationPaths } from './runtime/paths.mjs'
import { startStack } from './runtime/stack.mjs'

const publicOrigin = 'http://acde.local'
const lifetime = new AbortController()
let state = { phase: 'starting', message: 'Preparing the local Huly services. This window will open automatically when they are ready.' }
let liveStack
let stopping = false

function failed(error) {
  if (stopping) return
  state = { phase: 'failed', message: error.message }
  console.error('Huly startup:', error.message)
}

const boot = (async () => {
  const { dataDir, cacheDir } = await applicationPaths()
  const payloadDir = await ensurePayload({ dataDir: cacheDir })
  if (stopping) return
  state.message = 'Starting PostgreSQL, object storage and the Huly workspace services.'
  liveStack = await startStack({ dataDir, payloadDir, publicOrigin, signal: lifetime.signal, onFailure: failed })
  if (stopping) { await liveStack.stop(); return }
  if (state.phase !== 'failed') state = { phase: 'ready', services: liveStack.services, serviceSockets: liveStack.serviceSockets }
})().catch(failed)

const gateway = createGateway(() => state, publicOrigin, boot)
// acdev redirects this backend listener into this application's private socket.
gateway.listen(Number(process.env.PORT || 3000), '127.0.0.1')

async function shutdown() {
  if (stopping) return
  stopping = true
  lifetime.abort()
  gateway.close()
  await boot
  if (liveStack) await liveStack.stop()
}
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => { shutdown().catch(error => { console.error(error.message); process.exitCode = 1 }) })
}
