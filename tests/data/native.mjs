// Runs in a clean Linux x86_64 user session with only Node + the staged payload.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { startData } from '../../runtime/data.mjs'

const payloadDir = resolve(process.argv[2]), dataDir = await mkdtemp(join(tmpdir(), 'huly-data-test-'))
const ports = { postgres: 36542, minio: 36543, minioConsole: 36544 }
const credentials = { postgresPassword: randomBytes(24).toString('hex'), minioAccess: 'huly-test', minioSecret: randomBytes(24).toString('hex') }
const children = []
async function launch(name, fn, args, opts) {
  const child = spawn(fn, args, { ...opts, env: { ...process.env, ...opts.env }, stdio: ['ignore','inherit','inherit'] })
  children.push([name, child])
  return child
}
async function waitForPort(name, port) {
  for (let n = 0; n < 300; n++) {
    const child = children.find(([s]) => s === name)[1]
    assert.equal(child.exitCode, null, name + ' exited')
    const open = await new Promise(r => {
      const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); r(true) }); s.on('error', () => r(false))
    })
    if (open) return
    await sleep(100)
  }
  throw Error('not listening: ' + name)
}
async function stop() {
  await Promise.all(children.splice(0).map(async ([name, child]) => {
    if (child.exitCode != null || child.signalCode != null) return
    const closed = once(child, 'close')
    child.kill(name === 'postgres' ? 'SIGINT' : 'SIGTERM')
    await closed
  }))
}
const pgBin = join(payloadDir, 'data/postgres/bin/psql')
function query(sql) {
  return execFileSync(pgBin, ['-X','-Atc',sql], { encoding: 'utf8', env: { PATH: process.env.PATH,
    PGHOST: '127.0.0.1', PGPORT: String(ports.postgres), PGUSER: 'huly', PGDATABASE: 'huly', PGPASSWORD: credentials.postgresPassword } }).trim()
}
// AWS Signature V4 authenticates even when the public internet is unavailable.
async function s3(method, path, body = '') {
  const host = '127.0.0.1:' + ports.minio, date = new Date().toISOString().replace(/[:-]|\.\d{3}/g, ''), day = date.slice(0,8)
  const hash = (s) => createHash('sha256').update(s).digest('hex')
  const mac = (key,s) => createHmac('sha256', key).update(s).digest()
  const digest = hash(body), scope = day + '/us-east-1/s3/aws4_request'
  const names = 'host;x-amz-content-sha256;x-amz-date'
  const canonical = [method,path,'',`host:${host}\nx-amz-content-sha256:${digest}\nx-amz-date:${date}\n`,names,digest].join('\n')
  const key = [day,'us-east-1','s3','aws4_request'].reduce(mac, Buffer.from('AWS4' + credentials.minioSecret))
  const signature = mac(key, ['AWS4-HMAC-SHA256',date,scope,hash(canonical)].join('\n')).toString('hex')
  const r = await fetch('http://' + host + path, { method, body: method === 'PUT' ? body : undefined,
    headers: { 'x-amz-date':date, 'x-amz-content-sha256':digest,
      'Authorization': 'AWS4-HMAC-SHA256 Credential=' + credentials.minioAccess + '/' + scope + ', SignedHeaders=' + names + ', Signature=' + signature } })
  const content = await r.text()
  assert.ok(r.ok, method + ' ' + path + ': ' + r.status + ' ' + content)
  return content
}
try {
  const start = () => startData({ payloadDir, dataDir, ports, credentials, launch, waitForPort, signal: AbortSignal.timeout(90_000) })
  const config = await start()
  assert.equal(new URL(config.dbUrl).hostname, '127.0.0.1')
  assert.equal(await config.queryStatus('SHOW shared_buffers;'), '16MB')
  assert.equal(await config.queryStatus('SHOW transaction_read_only;'), 'on')
  assert.equal(query('SELECT count(*) FROM communication._migrations'), '42')
  assert.equal(query("SELECT octet_length(gen_random_bytes(16))"), '16')
  assert.equal(query("SELECT to_regclass('communication.message_index')"), 'communication.message_index')
  query('CREATE TABLE restart_test (value text); INSERT INTO restart_test VALUES (\'kept\')')
  await s3('PUT', '/huly-test')
  await s3('PUT', '/huly-test/asset.txt', 'durable object')
  await stop()
  await start()
  assert.equal(query('SELECT value FROM restart_test'), 'kept')
  assert.equal(await s3('GET', '/huly-test/asset.txt'), 'durable object')
  console.log('PASS: packaged PostgreSQL 16 + pgcrypto + 42 Huly migrations + authenticated MinIO; both survived restart')
} finally { await stop(); await rm(dataDir, { recursive: true, force: true }) }
