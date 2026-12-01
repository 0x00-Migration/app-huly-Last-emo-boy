import assert from 'node:assert/strict'
import { once } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import test from 'node:test'
import { siteNetwork } from '../../runtime/site-network.mjs'
import { checkBroker } from '../../runtime/stack-site.mjs'

const site = { redpandaBrokers: 'broker.test:9092', elasticsearchUrl: 'http://search.test:9200' }

async function proxy(t, handler) {
  const p = http.createServer()
  p.on('connect',handler)
  p.listen(0, '127.0.0.1')
  await once(p,'listening')
  t.after(() => p.close())
  return { HTTP_PROXY: 'http://127.0.0.1:' + p.address().port }
}

test('private site sockets have fixed destinations; proxy policy denial propagates without retrying directly', async t => {
  const requests = []
  const env = await proxy(t,(r,s) => {
    requests.push(r.url)
    s.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
  })
  const ctrl = new AbortController()
  const network = await siteNetwork(site,ctrl.signal,env)
  t.after(()=>network.close())
  assert.deepEqual(Object.keys(network.routes).sort(),['broker.test:9092','search.test:9200'])
  await assert.rejects(checkBroker(site.redpandaBrokers,AbortSignal.timeout(2000),network,new Set([site.redpandaBrokers])), /403/)
  assert.deepEqual(requests,['broker.test:9092'])
  await network.close()
  const s = net.connect(network.routes['broker.test:9092'])
  const [err] = await once(s,'error')
  assert.equal(err.code,'ENOENT')
})

test('loopback and NO_PROXY sites remain direct even in a managed app', async () => {
  const network = await siteNetwork({...site, redpandaBrokers:'127.0.0.1:9092'},new AbortController().signal,
    {HTTP_PROXY:'http://127.0.0.1:3128',NO_PROXY:'search.test:9200'})
  assert.deepEqual(Object.keys(network.routes), [])
  await network.close()
})

test('Kafka metadata cannot grant another destination without the operator listing its advertised endpoint', async t => {
  const extra = 'other-broker.test'
  const env = await proxy(t,(_r,s) => {
    s.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    s.once('data',request=>{
      assert.equal(request.readInt16BE(4),3)
      const size=4+4+4+2+extra.length+4+2+4+4
      const frame=Buffer.alloc(size+4)
      frame.writeInt32BE(size); frame.writeInt32BE(1,4); frame.writeInt32BE(1,8)
      frame.writeInt16BE(extra.length,16); frame.write(extra,18); frame.writeInt32BE(9093,18+extra.length)
      frame.writeInt16BE(-1,22+extra.length)
      s.end(frame)
    })
  })
  const network = await siteNetwork(site,new AbortController().signal,env)
  t.after(()=>network.close())
  await assert.rejects(checkBroker(site.redpandaBrokers,AbortSignal.timeout(2000),network,new Set([site.redpandaBrokers])),/other-broker.test:9093.*site.json/)
  assert.equal(network.routes['other-broker.test:9093'],undefined)
})
