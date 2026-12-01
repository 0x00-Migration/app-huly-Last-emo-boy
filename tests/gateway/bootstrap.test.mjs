import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readBootstrap } from '../../gateway/bootstrap.mjs'
import { createGateway } from '../../gateway/proxy.mjs'

test('new windows reuse original public bootstrap bytes, never file contents or account responses', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'huly-ui-'))
  await Promise.all([writeFile(join(dir, 'index.html'), '<main>original entry</main>'), writeFile(join(dir, 'branding.json'), '{"brand":true}')])
  const socket = join(dir, 'front'), requests = [], config = ' { "MODEL_VERSION" : "0.7.426" }\n'
  let broken = true
  const front = createServer((req, res) => {
    requests.push({ path: req.url, cookie: req.headers.cookie })
    if (req.url === '/config.json') {
      res.writeHead(broken ? 503 : 200, {'content-type':'application/json'})
      return res.end(broken ? '{"status":"starting"}' : config)
    }
    res.end(req.headers.cookie ?? 'none')
  })
  front.listen(socket)
  await once(front, 'listening')
  const state = { phase:'ready', services:{ front:'http://127.0.0.1:1',account:'http://127.0.0.1:1' },
    serviceSockets:{ front:socket,account:socket }, bootstrap:await readBootstrap(dir) }
  const gateway = createGateway(() => state, 'http://acde.local')
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  t.after(async () => {
    gateway.closeAllConnections(); front.closeAllConnections()
    await Promise.all([gateway, front].map(s => new Promise(resolve => s.close(resolve))))
    await rm(dir, { recursive:true,force:true })
  })
  const request = (path, headers = {}) => fetch('http://127.0.0.1:' + gateway.address().port + path, { headers })
  for (const path of ['/', '/workbench/acme/tracker', '/login']) assert.equal(await (await request(path, {accept:'text/html'})).text(), '<main>original entry</main>')
  assert.equal(await (await request('/branding.json')).text(), '{"brand":true}')
  assert.equal(requests.length, 0)
  assert.equal((await request('/config.json')).status, 503)
  broken = false
  const results = await Promise.all(['session=a', 'session=b'].map(cookie => request('/config.json', {cookie})))
  for (const response of results) { assert.match(response.headers.get('cache-control'), /no-store/); assert.equal(await response.text(), config) }
  assert.deepEqual(requests, [{path:'/config.json',cookie:undefined},{path:'/config.json',cookie:undefined}])
  for (const path of ['/files/blob', '/_accounts']) {
    for (const cookie of ['a=1','a=2']) assert.equal(await (await request(path,{cookie})).text(), cookie)
  }
  assert.equal(requests.length, 6)
  // A different installation/gateway lifetime must observe a new response.
  state.bootstrap = await readBootstrap(dir)
  broken = true
  assert.equal((await request('/config.json')).status, 503)
})
