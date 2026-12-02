import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { activationSockets, demandProcesses, optionalService } from './activation.mjs'
import { rendererHeadroom, watchWorkspaces, workspaceObserver } from './workspace-demand.mjs'
import { startData } from './data.mjs'
import { installation, portNames, readSite, serviceEnvs, serviceNames } from './stack-config.mjs'
import { allocatePorts, processGroup, writeLoopbackPreload } from './stack-process.mjs'
import { checkSite } from './stack-site.mjs'
import { siteNetwork } from './site-network.mjs'

// Limits leave room for the other Huly processes and the native desktop renderer.
const heapMiB = { account: 112, workspace: 160, transactor: 144, fulltext: 128, collaborator: 72, front: 72, stats: 48, rekoni: 48 }

export async function startStack(options) {
  const { dataDir, payloadDir, publicOrigin, onFailure, signal: lifetime } = options
  if (!dataDir || !payloadDir) throw new Error('Huly needs a private data directory and its extracted runtime payload.')
  const controller = new AbortController()
  const { signal } = controller
  let group, network, sockets
  let ready = false
  let failure
  let stopping
  function stop() {
    if (stopping) return stopping
    controller.abort()
    lifetime?.removeEventListener('abort', stop)
    stopping = Promise.all([group?.stop(), sockets?.stop(), network?.close()])
    return stopping
  }
  function fail(error) {
    if (failure || signal.aborted) return
    failure = error
    const cleanup = stop()
    if (ready) {
      onFailure?.(error)
      cleanup.catch(e => console.error('Huly shutdown:', e.message))
    }
  }
  lifetime?.throwIfAborted()
  lifetime?.addEventListener('abort', stop, { once: true })
  try {
    const site = await readSite(dataDir, options)
    network = await siteNetwork(site, signal)
    await checkSite(site, signal, network)
    const manifest = JSON.parse(await readFile(join(payloadDir, 'huly', 'launch.json'), 'utf8'))
    for (const n of serviceNames) {
      if (!manifest[n]?.command || !manifest[n]?.cwd || !Array.isArray(manifest[n].args)) {
        throw new Error('Incomplete Huly payload: no launch entry for ' + n)
      }
    }
    const credentials = await installation(dataDir)
    const ports = await allocatePorts(portNames, signal)
    let preload
    group = await processGroup(dataDir, signal, fail)
    const { launch, waitForPort } = group
    const { dbUrl, storageConfig, queryStatus } = await startData({ payloadDir, dataDir, ports, credentials, launch, waitForPort, signal })
    const { envs, services } = serviceEnvs({ ports, dbUrl, storageConfig, credentials, site, publicOrigin })
    const observe = workspaceObserver(queryStatus, signal)
    const begin = async name => {
      // The cold Node bundles compete with the renderer for page-in memory.
      // Yield only the background consumer, not an active search connection.
      if (options.activateFront && (name === 'front' || name === 'collaborator')) await sockets.restIdleIndex()
      // The UI can request collaboration/search immediately after the worker publishes "active",
      // before the next monitor poll. Reclaim the finished migration process before loading another bundle.
      if (['collaborator', 'fulltext', 'stats', 'rekoni'].includes(name) && demand.active('workspace')) {
        if (!(await observe()).pending) await demand.rest('workspace')
      }
      const entry = manifest[name]
      const env = { UV_THREADPOOL_SIZE: '2', TOKIO_WORKER_THREADS: '2', RAYON_NUM_THREADS: '2', MALLOC_ARENA_MAX: '2', ...entry.env, ...envs[name] }
      let args = entry.args
      if (heapMiB[name]) {
        env.NODE_OPTIONS = '--require=' + JSON.stringify(preload)
        args = ['--max-old-space-size=' + heapMiB[name], '--max-semi-space-size=1', '--optimize-for-size', '--v8-pool-size=1', ...args]
      }
      const onFailure = optionalService(name, options.activateFront) ? error => {
        demand.lost(name)
        console.warn('Huly optional service:', error.message)
      } : undefined
      await group.start(name, resolve(payloadDir, entry.command), args, { cwd:resolve(payloadDir, entry.cwd), env, onFailure }, ports[name])
    }
    const demand = demandProcesses(begin, group.retire)
    sockets = await activationSockets({ ports, demand, signal, fail, activateFront: options.activateFront })
    preload = await writeLoopbackPreload(dataDir, { ...network.routes, ...sockets.routes })
    for (const name of ['kvs', 'pulse', 'account', 'transactor']) await begin(name)
    // API callers historically connect directly to services.front. The desktop gateway
    // opts into the socket transport so only its stateless front can sleep between requests.
    if (!options.activateFront) await begin('front')
    const rendererNeedsMemory = options.activateFront && process.platform === 'linux' ? rendererHeadroom() : undefined
    watchWorkspaces({ observe, demand, signal,
      restIdleIndex: options.activateFront ? sockets.restIdleIndex : undefined,
      yieldBackground: () => options.activateFront && (demand.starting('front') || demand.starting('collaborator') || rendererNeedsMemory?.()) }).catch(error => {
      if (!signal.aborted) fail(new Error('Huly workspace state monitor: ' + error.message))
    })
    signal.throwIfAborted()
    ready = true
    return { services, serviceSockets: sockets.serviceSockets, stop }
  } catch (error) {
    await stop()
    throw failure ?? error
  }
}
