import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { startData } from './data.mjs'
import { installation, portNames, readSite, serviceEnvs, serviceNames } from './stack-config.mjs'
import { allocatePorts, processGroup, writeLoopbackPreload } from './stack-process.mjs'
import { checkSite } from './stack-site.mjs'
import { siteNetwork } from './site-network.mjs'

export async function startStack(options) {
  const { dataDir, payloadDir, publicOrigin, onFailure, signal: lifetime } = options
  if (!dataDir || !payloadDir) throw new Error('Huly needs a private data directory and its extracted runtime payload.')
  const controller = new AbortController()
  const { signal } = controller
  let group, network
  let ready = false
  let failure
  let stopping
  function stop() {
    if (stopping) return stopping
    controller.abort()
    lifetime?.removeEventListener('abort', stop)
    stopping = Promise.all([group?.stop(), network?.close()])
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
    const preload = await writeLoopbackPreload(dataDir, network.routes)
    group = await processGroup(dataDir, signal, fail)
    const { launch, waitForPort } = group
    const { dbUrl, storageConfig } = await startData({ payloadDir, dataDir, ports, credentials, launch, waitForPort, signal })
    const { envs, services } = serviceEnvs({ ports, dbUrl, storageConfig, credentials, site, publicOrigin })
    const begin = async name => {
      const entry = manifest[name]
      const env = { ...entry.env, ...envs[name] }
      if (!['kvs', 'pulse'].includes(name)) env.NODE_OPTIONS = '--require=' + JSON.stringify(preload)
      await launch(name, resolve(payloadDir, entry.command), entry.args, { cwd: resolve(payloadDir, entry.cwd), env })
      if (ports[name]) await waitForPort(name, ports[name])
    }
    await Promise.all(['stats', 'rekoni', 'kvs', 'pulse'].map(begin))
    await begin('account')
    await Promise.all(['transactor', 'fulltext', 'collaborator'].map(begin))
    await begin('workspace') // upstream worker polls the internal accounts API, and has no TCP listener
    await begin('front')
    signal.throwIfAborted()
    ready = true
    return { services, stop }
  } catch (error) {
    await stop()
    throw failure ?? error
  }
}
