import { DatabaseSync } from 'node:sqlite'
import { chmod, lstat, mkdir, open, unlink } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// The same private disk directory is mounted in all of this app's windows.
// SQLite's OS lock survives neither a crashed backend nor its entire scope.
// Never unlink the database: contenders must lock the very same inode.
function tryOwner(db) {
  try { db.exec('BEGIN IMMEDIATE'); return true }
  catch (error) { if (error.errcode === 5) return false; throw error } // SQLITE_BUSY
}

function connect(path, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path, signal, allowHalfOpen: true })
    socket.once('error', reject)
    socket.once('connect', () => resolve(socket))
  })
}

const notListening = e => ['ENOENT', 'ECONNREFUSED', 'ECONNRESET'].includes(e.code)

// No HTTP decoding or route rewriting on this hop. In particular a POST is never
// replayed, and upgrade headers and already buffered WebSocket frames pass unchanged.
function windowRelay(path, signal) {
  const clients = new Set()
  const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, async client => {
    clients.add(client)
    const closed = new AbortController()
    client.once('error', () => client.destroy())
    client.once('close', () => { clients.delete(client); closed.abort() })
    const lifetime = AbortSignal.any([signal, closed.signal])
    try {
      while (!lifetime.aborted) {
        let peer
        try { peer = await connect(path, lifetime) }
        catch (error) {
          if (!notListening(error)) throw error
          // The lock winner is still binding, or the previous window is exiting.
          await delay(80, undefined, { signal: lifetime })
          continue
        }
        peer.on('error', () => client.destroy())
        peer.on('close', () => client.destroy())
        client.pipe(peer).pipe(client)
        return
      }
    } catch (error) {
      if (!lifetime.aborted) console.error('Huly gateway connection:', error.message)
      client.destroy()
    }
  })
  return { server, close() {
    if (server.listening) server.close()
    for (const client of clients) client.destroy()
  } }
}

export async function sharedGateway(dataDir, makeOwner, onError) {
  const dir = join(dataDir, 'gateway')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  // Linux sockaddr_un has room for 107 bytes. The fd path resolves to the same
  // disk inode even in different mount namespaces and with a long CLI profile.
  const directory = await open(dir, 'r')
  let db
  try { db = new DatabaseSync(join(dir, 'owner.sqlite')); db.exec('PRAGMA busy_timeout=0') }
  catch (error) { db?.close(); await directory.close(); throw error }
  const physicalPath = join(dir, 'g.sock')
  const path = Buffer.byteLength(physicalPath) <= 103 ? physicalPath : '/proc/self/fd/' + directory.fd + '/g.sock'
  const lifetime = new AbortController()
  const { signal } = lifetime
  const relay = windowRelay(path, signal)
  const upgraded = new Set()
  let owner, listening
  async function run() {
    while (!signal.aborted) {
      if (tryOwner(db)) {
        // Only the transaction owner may remove a socket. Never replace a regular file.
        const prior = await lstat(physicalPath).catch(e => { if (e.code !== 'ENOENT') throw e })
        if (prior) {
          if (!prior.isSocket()) throw new Error('Huly gateway path is not a socket: ' + physicalPath)
          // A reachable listener is not stale, even if it predates this lock protocol.
          let peer
          try { peer = await connect(path, signal) }
          catch (error) { if (error.code !== 'ECONNREFUSED' && error.code !== 'ENOENT') throw error }
          if (peer) { peer.destroy(); throw new Error('Huly gateway socket is already in use: ' + physicalPath) }
          await unlink(physicalPath).catch(e => { if (e.code !== 'ENOENT') throw e })
        }
        signal.throwIfAborted()
        owner = makeOwner()
        owner.server.on('upgrade', (_req, socket) => {
          upgraded.add(socket); socket.once('close', () => upgraded.delete(socket))
        })
        await new Promise((resolve, reject) => {
          owner.server.once('error', reject)
          owner.server.listen(path, resolve)
        })
        listening = true
        await chmod(physicalPath, 0o600)
        signal.throwIfAborted()
        owner.start()
        await new Promise(resolve => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', resolve, { once: true })
        })
        return
      }

      // An idle socket notices the other scope's death even if the surviving
      // window makes no new requests. No PID or heartbeat expiry is involved.
      try {
        const peer = await connect(path, signal)
        if (!peer.destroyed) await new Promise(resolve => { peer.once('close', resolve); peer.on('end', () => peer.end()) })
      } catch (error) {
        if (!notListening(error)) throw error
        await delay(80, undefined, { signal })
      }
    }
  }
  const finished = run().catch(error => {
    if (!signal.aborted) { lifetime.abort(); relay.close(); onError(error) }
  }).finally(async () => {
    relay.close()
    try {
      let closed
      if (listening) {
        closed = new Promise(resolve => owner.server.close(resolve))
        owner.server.closeAllConnections()
        for (const peer of upgraded) peer.destroy()
      }
      // A delayed listener close cannot unlink a successor's socket.
      await Promise.all([closed, owner?.stop()])
    } finally {
      db.close()
      await directory.close()
    }
  })
  return { server: relay.server, stop() { lifetime.abort(); return finished } }
}
