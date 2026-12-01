import { createGateway } from './gateway/proxy.mjs'
import { readBootstrap } from './gateway/bootstrap.mjs'
import { join } from 'node:path'
import { ensurePayload } from './runtime/payload.mjs'
import { applicationPaths } from './runtime/paths.mjs'
import { sharedGateway } from './runtime/shared-gateway.mjs'
import { startStack } from './runtime/stack.mjs'

const publicOrigin = 'http://acde.local'
const port = Number(process.env.PORT || 3000)
let shared, errorGateway, stopping = false

function workspace({ dataDir, cacheDir }) {
  const lifetime = new AbortController()
  let state = { phase: 'starting', message: 'Preparing the local Huly services. This window will open automatically when they are ready.' }
  let liveStack, boot
  const ready = Promise.withResolvers()
  function failed(error) {
    if (lifetime.signal.aborted) return
    state = { phase: 'failed', message: error.message }
    console.error('Huly startup:', error.message)
  }
  return {
    server: createGateway(() => state, publicOrigin, ready.promise),
    start() {
      boot = (async () => {
        const payloadDir = await ensurePayload({ dataDir: cacheDir })
        lifetime.signal.throwIfAborted()
        const bootstrap = await readBootstrap(join(payloadDir, 'huly', 'services', 'front', 'dist'))
        state.message = 'Starting PostgreSQL, object storage and the Huly workspace services.'
        liveStack = await startStack({ dataDir, payloadDir, publicOrigin, activateFront: true, signal: lifetime.signal, onFailure: failed })
        if (state.phase !== 'failed') state = { phase: 'ready', services: liveStack.services, serviceSockets: liveStack.serviceSockets, bootstrap, signal: lifetime.signal }
      })().catch(failed).finally(ready.resolve)
    },
    async stop() {
      lifetime.abort()
      await boot
      if (liveStack) await liveStack.stop()
    },
  }
}

function showFailure(error) {
  if (stopping) return
  console.error('Huly gateway:', error.message)
  errorGateway = createGateway(() => ({ phase: 'failed', message: error.message }), publicOrigin)
  errorGateway.listen(port, '127.0.0.1')
}

const init = (async () => {
  const paths = await applicationPaths()
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('This Huly package needs Dopame on x86-64 Linux.')
  shared = await sharedGateway(paths.dataDir, () => workspace(paths), error => {
    showFailure(error)
  })
  if (!stopping && !errorGateway) {
    // acdev translates this one window-local listener into its private socket.
    shared.server.listen(port, '127.0.0.1')
  }
})().catch(showFailure)

async function shutdown() {
  if (stopping) return
  stopping = true
  await init
  errorGateway?.close()
  await shared?.stop()
}
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => { shutdown().catch(error => { console.error(error.message); process.exitCode = 1 }) })
}
