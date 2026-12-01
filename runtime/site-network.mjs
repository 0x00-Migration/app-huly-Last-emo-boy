// Dopame OS grants applications HTTP CONNECT egress, not a host network interface.
// Each private socket below has exactly ONE immutable upstream from site.json. The system
// proxy resolves that name, applies its own LAN policy, and can reject the destination.
import http from 'node:http'
import net from 'node:net'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function authority(host, port) {
  host = host.toLowerCase().replace(/^\[|\]$/g, '')
  return (host.includes(':') ? '[' + host + ']' : host) + ':' + port
}

function proxyFor(host, port, secure, env) {
  host = host.replace(/^\[|\]$/g, '').toLowerCase()
  // Private peers such as the bundled PostgreSQL and the local development site stay local.
  if (host === 'localhost' || host === '::1' || /^127\./.test(host)) return
  const bypass = (env.no_proxy ?? env.NO_PROXY ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean)
  if (bypass.some(rule => rule === '*' || rule === host || rule === authority(host, port) ||
    ((rule.startsWith('.') || rule.startsWith('*.')) && host.endsWith(rule.replace(/^\*/, ''))))) return
  const plain = env.http_proxy || env.HTTP_PROXY
  const proxy = (secure && (env.https_proxy || env.HTTPS_PROXY)) || plain || env.https_proxy || env.HTTPS_PROXY
  if (!proxy) {
    if (env.all_proxy || env.ALL_PROXY) throw Error('The Huly site transport needs the system HTTP CONNECT proxy (HTTP_PROXY), not a SOCKS-only configuration.')
    return
  }
  const parsed = new URL(proxy)
  if (parsed.protocol !== 'http:' || parsed.username || parsed.password) throw Error('Huly needs a system HTTP CONNECT proxy without embedded credentials.')
  return parsed
}

export async function siteNetwork(site, signal, env = process.env) {
  const allowed = new Map()
  function add(url) {
    const port = url.port || (url.protocol === 'https:' ? '443' : '80')
    const key = authority(url.hostname, port)
    const proxy = proxyFor(url.hostname, port, url.protocol === 'https:', env)
    if (proxy) allowed.set(key, proxy)
  }
  for (const broker of site.redpandaBrokers.split(',')) add(new URL('tcp://' + broker))
  add(new URL(site.elasticsearchUrl))
  const routes = Object.create(null)
  const failures = new Map()
  if (!allowed.size) return { routes, failures, close: async () => {} }
  const dir = await mkdtemp(join(tmpdir(), 'huly-site-'))
  const servers = [], sockets = new Set(), requests = new Set()
  let closing
  function close() {
    if (closing) return closing
    signal.removeEventListener('abort', close)
    closing = (async () => {
      for (const req of requests) req.destroy()
      for (const socket of sockets) socket.destroy()
      await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))))
      await rm(dir, {recursive: true, force: true})
    })()
    return closing
  }
  function track(s) { sockets.add(s); s.once('close', () => sockets.delete(s)) }
  signal.addEventListener('abort', close, { once: true })
  try {
    for (const [dest, proxy] of allowed) {
      signal.throwIfAborted()
      const server = net.createServer(client => {
        track(client)
        const req = http.request({ host: proxy.hostname.replace(/^\[|\]$/g,''), port: Number(proxy.port || 80),
          method: 'CONNECT', path: dest, agent: false, headers: { Host: dest } })
        requests.add(req)
        const timeout = setTimeout(() => req.destroy(Error('CONNECT timed out')), 6000)
        function done() { clearTimeout(timeout); requests.delete(req) }
        req.once('error', error => { done(); failures.set(dest, error.message); client.destroy() })
        client.once('error', () => req.destroy())
        client.once('close', () => req.destroy())
        req.once('connect', (response, upstream, head) => {
          done()
          if (response.statusCode !== 200) {
            failures.set(dest, 'system proxy rejected CONNECT (HTTP ' + response.statusCode + ')')
            upstream.destroy(); client.destroy(); return
          }
          failures.delete(dest)
          track(upstream)
          upstream.once('error', () => client.destroy())
          client.once('close', () => upstream.destroy())
          upstream.once('close', () => client.destroy())
          if (head.length) client.write(head)
          client.pipe(upstream).pipe(client)
        })
        req.end()
      })
      servers.push(server)
      const socket = join(dir, String(servers.length))
      server.listen(socket)
      await once(server, 'listening', { signal })
      routes[dest] = socket
    }
    return { routes, failures, close }
  } catch (error) { await close(); throw error }
}

// The bundled Node clients keep their original broker addresses and Elasticsearch
// HTTPS authority/SNI. Redirect only the transport socket for configured destinations.
// This function is serialized verbatim into the existing private Node preload.
export function installSiteRoutes(net, routes) {
  const connect = net.Socket.prototype.connect
  net.Socket.prototype.connect = function (...args) {
    const a = Array.isArray(args[0]) ? args[0] : args
    const opts = typeof a[0] === 'object' ? a[0] : { port: a[0], host: typeof a[1] === 'string' ? a[1] : undefined }
    if (!opts || opts.path || !opts.host || !opts.port) return connect.apply(this, args)
    const host = opts.host.toLowerCase().replace(/^\[|\]$/g,'')
    const dest = (host.includes(':') ? '[' + host + ']' : host) + ':' + opts.port
    if (!Object.hasOwn(routes, dest)) return connect.apply(this, args)
    const o = {...opts, path: routes[dest]}
    delete o.port
    delete o.host
    const callback = a.at(-1)
    return typeof callback === 'function' ? connect.call(this, o, callback) : connect.call(this, o)
  }
}
