import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConnection, createServer } from 'node:net'
import { once } from 'node:events'
import { test } from 'node:test'
import { installation, readSite, serviceEnvs, portNames } from '../../runtime/stack-config.mjs'
import { allocatePorts, processGroup, writeLoopbackPreload } from '../../runtime/stack-process.mjs'
import { checkBroker } from '../../runtime/stack-site.mjs'

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'huly-runtime-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('per-install state survives concurrent first start and later restart; mode 0600', async t => {
  const dir = await scratch(t)
  const [a, b] = await Promise.all([installation(dir), installation(dir)])
  assert.deepEqual(a, b)
  assert.equal((await stat(join(dir, 'installation.json'))).mode & 0o777, 0o600)
  assert.notDeepEqual(a, await installation(await scratch(t)))
})

test('site.json endpoints, validated override, stable installation-scoped Kafka and ES', async t => {
  const dir = await scratch(t)
  const site = { redpandaBrokers:'kafka1:19092,kafka2:19092', elasticsearchUrl:'https://es:9200' }
  await writeFile(join(dir,'site.json'), JSON.stringify(site))
  assert.deepEqual(await readSite(dir, {}, {}), site)
  await assert.rejects(readSite(dir, {redpandaBrokers:'kafka:90000'}, {}), /host:port/)
  const ports = Object.fromEntries(portNames.map((name,i) => [name,30000+i]))
  const settings = {ports, site, credentials:await installation(dir), dbUrl:'postgresql://localhost/huly', storageConfig:'test', publicOrigin:'http://acde.local'}
  const { services, envs } = serviceEnvs(settings)
  assert.equal(envs.front.ACCOUNTS_URL, 'http://acde.local/_accounts')
  assert.equal(envs.front.ACCOUNTS_URL_INTERNAL, services.account)
  assert.equal(envs.account.TRANSACTOR_URL, services.transactor.replace('http:', 'ws:') + ';ws://acde.local/_transactor')
  assert.equal(envs.workspace.ACCOUNTS_DB_URL, settings.dbUrl)
  assert.equal(envs.workspace.FULLTEXT_URL, services.fulltext)
  assert.equal(envs.front.COLLABORATOR_URL, 'ws://acde.local/_collaborator')
  assert.equal(envs.fulltext.QUEUE_CONFIG, envs.transactor.QUEUE_CONFIG)
  assert.ok(envs.fulltext.ELASTIC_INDEX_NAME.endsWith(settings.credentials.installationId))
  assert.equal(envs.kvs.HULY_BIND_HOST, '127.0.0.1')
  assert.equal(envs.pulse.HULY_BIND_HOST, '127.0.0.1')
  assert.equal(envs.pulse.HULY_BIND_PORT, String(ports.pulse))
  assert.equal(envs.pulse.HULY_TOKEN_SECRET, settings.credentials.appSecret)
  assert.equal(envs.pulse.HULY_BACKEND, 'memory')
  assert.equal(envs.transactor.PULSE_URL, services.pulse)
  assert.equal(envs.front.PULSE_URL, 'http://acde.local/_pulse')
})

test('Node service binds only loopback, cannot inherit ACDE channel; stop releases port', async t => {
  const dir = await scratch(t)
  const ctrl = new AbortController()
  let failure
  const p = await processGroup(dir, ctrl.signal, e => {failure=e; ctrl.abort()})
  t.after(() => p.stop())
  const { service } = await allocatePorts(['service'],ctrl.signal)
  const preload = await writeLoopbackPreload(dir)
  const child = await p.launch('http', process.execPath, ['-e',
    `const server=require('node:http').createServer((q,r)=>r.end(JSON.stringify([server.address().address, process.env.ACDE_APP_CHANNEL ?? null])));
     server.listen(${service},'0.0.0.0')`],
    {cwd:dir, env:{NODE_OPTIONS:'--require='+JSON.stringify(preload)}})
  await p.waitForPort('http',service,4000)
  assert.deepEqual(await (await fetch('http://127.0.0.1:'+service)).json(), ['127.0.0.1',null])
  await p.stop()
  assert.equal(child.exitCode ?? child.signalCode, 'SIGTERM')
  assert.equal(failure,undefined)
  await assert.rejects(once(createConnection(service,'127.0.0.1'),'connect'), {code:'ECONNREFUSED'})
})

test('running child crash is attributed to that service and its private log; never echoes child output', async t => {
  const dir = await scratch(t)
  const ctrl = new AbortController()
  const {promise:failure,resolve} = Promise.withResolvers()
  const p = await processGroup(dir, ctrl.signal, e => {resolve(e); ctrl.abort()})
  const child = await p.launch('workspace',process.execPath,['-e',"console.error('test private config');process.exit(22)"],{cwd:dir})
  assert.match((await failure).message,/workspace stopped \(exit 22\)/)
  assert.equal((await stat(join(dir,'logs','workspace.log'))).mode & 0o777, 0o600)
  assert.match(await readFile(join(dir,'logs','workspace.log'),'utf8'), /test private config/)
  assert.equal(child.exitCode,22)
  await p.stop()
})

test('Kafka probe rejects non-Kafka even on an open TCP port', async () => {
  const server=createServer(s=>s.once('data',()=>s.end('HTTP/1.1 200 OK\r\n\r\n')))
  server.listen(0,'127.0.0.1')
  try {
    await once(server, 'listening')
    await assert.rejects(checkBroker('127.0.0.1:'+server.address().port,AbortSignal.timeout(2000)), /Kafka/)
  } finally {server.close()}
})
