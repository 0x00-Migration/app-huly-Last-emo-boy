import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A reconnect arriving during retirement waits for the old process to exit.
export function demandProcesses(begin, retire) {
  const states = new Map()
  function change(name, wanted) {
    const state = states.get(name) ?? { active:false, version:0, tail:Promise.resolve() }
    states.set(name, state)
    if (state.pending?.wanted === wanted) return state.pending.result
    const result = state.tail.then(async () => {
      if (state.active === wanted) return
      const version = state.version
      await (wanted ? begin : retire)(name)
      if (wanted && version !== state.version) throw new Error('Huly '+name+' exited during startup')
      state.active = wanted
    })
    const pending = {wanted, result}
    state.pending = pending
    // All requests already waiting see the actual error. A later request starts a new attempt.
    const settled = () => { if (state.pending === pending) state.pending = undefined }
    state.tail = result.then(settled, settled)
    return result
  }
  return {
    wake:name => change(name,true), rest:name => change(name,false), active:name => states.get(name)?.active === true,
    starting(name) { const state = states.get(name); return state?.pending?.wanted === true && !state.active },
    lost(name) { const state=states.get(name); if (state) { state.active=false; state.version++ } }
  }
}

// Accept the unmodified HTTP/WebSocket stream while the corresponding real server starts.
// Fulltext stays up to consume queue events. Collaborator's official maxDebounce is 60s.
export const optionalService = (name, activateFront) => name === 'front' ? activateFront : ['collaborator', 'stats', 'rekoni'].includes(name)
const idleMs = { stats: 10000, rekoni: 10000, collaborator: 65000, fulltext: null }
export async function activationSockets({ ports, demand, signal, fail, activateFront = false }) {
  const dir = await mkdtemp(join(tmpdir(), 'huly-app-'))
  const serviceSockets = {}, routes = {}, servers = [], peers = new Set(), timers = new Set()
  let stopping, restIdleIndex
  function stop() {
    if (stopping) return stopping
    signal.removeEventListener('abort', stop)
    stopping = (async () => {
      for (const timer of timers) clearTimeout(timer)
      for (const socket of peers) socket.destroy()
      await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))))
      await rm(dir, { recursive: true, force: true })
    })()
    return stopping
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    for (const [name, idleTime] of Object.entries(activateFront ? { ...idleMs, front: 5000 } : idleMs)) {
      signal.throwIfAborted()
      let count = 0, idle
      // Only the background Kafka consumer may yield its memory during workspace
      // import. Never drop a live search stream. A new connection queues a wake
      // behind retirement and the workspace monitor resumes indexing on completion.
      if (name === 'fulltext') restIdleIndex = () => count === 0 && demand.active(name) ? demand.rest(name) : undefined
      const path = join(dir, name + '.sock')
      const server = createServer({ pauseOnConnect: true }, async client => {
        count++; peers.add(client)
        clearTimeout(idle); timers.delete(idle)
        let upstream
        client.once('error', () => client.destroy())
        client.once('close', () => {
          peers.delete(client); upstream?.destroy()
          if (--count !== 0 || signal.aborted || idleTime === null) return
          idle = setTimeout(() => {
            timers.delete(idle)
            if (!count && !signal.aborted) demand.rest(name).catch(error => {
              if (optionalService(name, activateFront)) console.warn('Huly optional service shutdown:', error.message)
              else fail(error)
            })
          }, idleTime)
          idle.unref(); timers.add(idle)
        })
        try {
          await demand.wake(name)
          if (client.destroyed || signal.aborted) return client.destroy()
          upstream = createConnection({ host: '127.0.0.1', port: ports[name] })
          peers.add(upstream)
          upstream.once('error', () => client.destroy())
          upstream.once('close', () => { peers.delete(upstream); client.destroy() })
          client.pipe(upstream).pipe(client)
        } catch (error) { client.destroy(); if (!signal.aborted && !optionalService(name, activateFront)) fail(error) }
      })
      servers.push(server)
      server.listen(path)
      await once(server, 'listening', { signal })
      serviceSockets[name] = path
      routes['127.0.0.1:' + ports[name]] = path
    }
    return { serviceSockets, routes, restIdleIndex, stop }
  } catch (error) { await stop(); throw error }
}
