import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A reconnect arriving during retirement waits for the old process to exit.
export function demandProcesses(begin, retire) {
  const states = new Map()
  function change(name, wanted) {
    const state = states.get(name) ?? { active: false, tail: Promise.resolve() }
    states.set(name, state)
    state.tail = state.tail.then(async () => {
      if (wanted === state.active) return
      await (wanted ? begin : retire)(name)
      state.active = wanted
    })
    return state.tail
  }
  return { wake: name => change(name, true), rest: name => change(name, false), active: name => states.get(name)?.active === true }
}

// Accept the unmodified HTTP/WebSocket stream while the corresponding real server starts.
// Fulltext stays up to consume queue events. Collaborator's official maxDebounce is 60s.
const idleMs = { stats: 10000, rekoni: 10000, collaborator: 65000, fulltext: null }
export async function activationSockets({ ports, demand, signal, fail, activateFront = false }) {
  const dir = await mkdtemp(join(tmpdir(), 'huly-app-'))
  const serviceSockets = {}, routes = {}, servers = [], peers = new Set(), timers = new Set()
  let stopping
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
            if (!count && !signal.aborted) demand.rest(name).catch(fail)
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
        } catch (error) { client.destroy(); if (!signal.aborted) fail(error) }
      })
      servers.push(server)
      server.listen(path)
      await once(server, 'listening', { signal })
      serviceSockets[name] = path
      routes['127.0.0.1:' + ports[name]] = path
    }
    return { serviceSockets, routes, stop }
  } catch (error) { await stop(); throw error }
}
