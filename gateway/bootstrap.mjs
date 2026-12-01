import { readFile } from 'node:fs/promises'
import { get } from 'node:http'
import { join } from 'node:path'

const html = 'text/html; charset=utf-8'
const json = 'application/json; charset=utf-8'
const entryPaths = /^\/(login|workbench)(?:\/|$)/

// Front sends the same index file for SPA navigation. Branding is a shipped
// file; /config.json serializes this Front's startup configuration, not the
// request or the signed-in account. Keep that original response for this
// stack's lifetime only. Files, APIs and WebSockets always use their services.
export async function readBootstrap(dist) {
  const [index, brands] = await Promise.all(['index.html', 'branding.json'].map(file => readFile(join(dist, file))))
  let config
  return function bootstrap(req, stack, origin, signal) {
    if (req.method !== 'GET' && req.method !== 'HEAD' || req.headers.range) return
    const path = req.url.split('?')[0]
    if (path === '/' || path === '/index.html' ||
        (entryPaths.test(path) && !/\.[^/]+$/.test(path) && req.headers.accept?.includes('text/html'))) {
      return { body: index, type: html, status: 200 }
    }
    if (path === '/branding.json') return { body: brands, type: json, status: 200 }
    if (path !== '/config.json') return
    if (!config) {
      config = readConfig(stack, origin, signal).then(response => {
        if (response.status !== 200) config = undefined
        return response
      }, error => { config = undefined; throw error })
    }
    return config
  }
}

function readConfig(stack, origin, signal) {
  const endpoint = new URL(stack.services.front)
  return new Promise((resolve, reject) => {
    // The bootstrap request is public, even when the browser already has a
    // session cookie. Don't mix credentials into a result shared by windows.
    const call = get({
      hostname: endpoint.hostname, port: endpoint.port, socketPath: stack.serviceSockets?.front,
      path: '/config.json', signal, agent: false,
      headers: { host: origin.host, accept: 'application/json', 'accept-encoding': 'identity' },
    }, async reply => {
      try {
        const parts = []
        for await (const chunk of reply) parts.push(chunk)
        const body = Buffer.concat(parts)
        if (reply.statusCode === 200) JSON.parse(body.toString('utf8'))
        resolve({ body, status: reply.statusCode, type: reply.headers['content-type'] ?? json })
      } catch (error) { reject(error) }
    })
    call.once('error', reject)
  })
}
