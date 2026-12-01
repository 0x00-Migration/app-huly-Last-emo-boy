import { createServer, request, STATUS_CODES } from 'node:http'
import { pipeline } from 'node:stream'

const prefixes = new Map([
  ['_accounts', 'account'], ['_transactor', 'transactor'], ['_collaborator', 'collaborator'],
  ['_stats', 'stats'], ['_rekoni', 'rekoni'], ['_kvs', 'kvs'],
])

// Match the upstream .huly.nginx locations without decoding object names, tokens, or search strings.
export function route(url) {
  const i = url.indexOf('?')
  const path = i < 0 ? url : url.slice(0, i)
  const query = i < 0 ? '' : url.slice(i)
  const slash = path.indexOf('/', 1)
  const first = path.slice(1, slash < 0 ? undefined : slash)
  // HulyPulse's browser endpoint is a WebSocket; its private HTTP API stays on loopback.
  if (first === '_pulse' && (slash < 0 || path.slice(slash) === '/')) return { service: 'pulse', path: '/ws' + query }
  const service = prefixes.get(first)
  if (service) return { service, path: (slash < 0 ? '/' : path.slice(slash)) + query }
  return { service: path.startsWith('/eyJ') ? 'transactor' : 'front', path: url }
}

function hopHeaders(headers) {
  const out = { ...headers }
  for (const key of String(headers.connection ?? '').split(',')) delete out[key.trim().toLowerCase()]
  for (const key of ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade']) delete out[key]
  return out
}

function upstreamRequest(req, state, publicOrigin, upgrade = false) {
  const { service, path } = route(req.url)
  const target = new URL(state.services[service])
  const headers = hopHeaders(req.headers)
  headers.host = publicOrigin.host
  headers['x-forwarded-host'] = publicOrigin.host
  headers['x-forwarded-proto'] = publicOrigin.protocol.slice(0, -1)
  delete headers['x-forwarded-for']
  if (upgrade) {
    headers.connection = 'Upgrade'
    headers.upgrade = req.headers.upgrade
  }
  return request({ hostname: target.hostname, port: target.port, socketPath: state.serviceSockets?.[service], method: req.method, path, headers })
}

function isDocument(req) {
  return (req.method === 'GET' || req.method === 'HEAD') &&
    ((req.headers.accept ?? '').includes('text/html') || req.url.split('?')[0] === '/')
}

function streamHttp(req, res, state, publicOrigin) {
  if (state.phase !== 'ready') {
    const waiting = state.phase === 'starting'
    const page = isDocument(req)
    res.writeHead(503, { 'content-type': page ? 'text/html; charset=utf-8' : 'application/json',
      'cache-control': 'no-store', ...(waiting ? { 'retry-after': '3' } : {}) })
    return res.end(page ? startupPage(state) : JSON.stringify({ status: state.phase, message: state.message }))
  }
  const upstream = upstreamRequest(req, state, publicOrigin)
  upstream.on('response', reply => {
    res.writeHead(reply.statusCode, hopHeaders(reply.headers))
    pipeline(reply, res, error => { if (error && !res.destroyed) res.destroy(error) })
  })
  upstream.on('error', () => {
    if (res.destroyed) return
    if (res.headersSent) return res.destroy()
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end('The local Huly service is unavailable.')
  })
  res.on('close', () => { if (!res.writableEnded) upstream.destroy() })
  req.on('error', err => upstream.destroy(err))
  req.pipe(upstream)
}

function upgradeHttp(req, socket, head, state, publicOrigin) {
  if (state.phase !== 'ready') return socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
  const upstream = upstreamRequest(req, state, publicOrigin, true)
  // Preserve the handshake, subprotocols and any first frame coalesced into either side's headers.
  upstream.on('upgrade', (reply, peer, upstreamHead) => {
    const lines = [`HTTP/1.1 ${reply.statusCode} ${reply.statusMessage}`]
    for (let i = 0; i < reply.rawHeaders.length; i += 2) lines.push(reply.rawHeaders[i] + ': ' + reply.rawHeaders[i + 1])
    socket.write(lines.join('\r\n') + '\r\n\r\n')
    if (upstreamHead.length) socket.write(upstreamHead)
    if (head.length) peer.write(head)
    peer.on('error', () => socket.destroy())
    socket.on('error', () => peer.destroy())
    peer.on('close', () => socket.destroy())
    socket.on('close', () => peer.destroy())
    peer.pipe(socket).pipe(peer)
  })
  upstream.on('response', reply => {
    reply.resume()
    socket.end(`HTTP/1.1 ${reply.statusCode} ${STATUS_CODES[reply.statusCode] ?? ''}\r\nConnection: close\r\n\r\n`)
  })
  upstream.on('error', () => { if (!socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n') })
  socket.on('error', () => upstream.destroy())
  socket.on('close', () => upstream.destroy())
  upstream.end()
}

function startupPage(state) {
  const waiting = state.phase === 'starting'
  const message = String(state.message).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Huly</title><script type="module" src="/huly-window.mjs"></script>
<style>:root{color-scheme:light dark}body{margin:0;padding:clamp(24px,8vw,96px);font:16px/1.55 system-ui,sans-serif}main{max-width:38rem}small{color:#82757b}h1{font-size:30px;letter-spacing:-.03em}p{overflow-wrap:anywhere}</style>
<main><small>Huly · Dopame</small><h1>${waiting ? 'Starting your workspace' : 'Huly could not start'}</h1><p>${message}</p>
${waiting ? '' : '<p>After correcting the problem, close all Huly windows and reopen the app.</p>'}</main>
</html>`
}

export function createGateway(getState, origin, booted) {
  const publicOrigin = new URL(origin)
  const server = createServer(async (req, res) => {
    // A navigation in the only Dopame window may tear down its backend. Keep the
    // original document request alive; the first page delivered is Huly itself.
    if (getState().phase === 'starting' && isDocument(req)) await booted
    if (res.destroyed) return
    const state = getState()
    const bootstrap = state.phase === 'ready' && state.bootstrap?.(req, state, publicOrigin, state.signal)
    if (!bootstrap) return streamHttp(req, res, state, publicOrigin)
    try {
      const { status, type, body } = await bootstrap
      if (res.destroyed) return
      res.writeHead(status, { 'content-type': type, 'content-length': body.length, 'cache-control': 'public, no-store, no-cache, must-revalidate, max-age=0' })
      res.end(req.method === 'HEAD' ? undefined : body)
    } catch {
      if (res.destroyed) return
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end('The local Huly front service could not supply its configuration.')
    }
  })
  server.on('upgrade', (req, socket, head) => upgradeHttp(req, socket, head, getState(), publicOrigin))
  return server
}
