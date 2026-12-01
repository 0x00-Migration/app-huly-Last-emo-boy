// Linux integration: kill only the JS controller. Its successor uses the same private disk but new ports.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startData } from '../../runtime/data.mjs'
import { allocatePorts, processGroup } from '../../runtime/stack-process.mjs'

const [payload, dir, mode] = process.argv.slice(2)
const payloadDir = resolve(payload)
async function controller(dataDir, role) {
  const lifetime = new AbortController(), { signal } = lifetime
  const group = await processGroup(dataDir, signal, error => lifetime.abort(error))
  const stop = () => { lifetime.abort(); return group.stop() }
  process.once('SIGTERM', stop)
  try {
    const ports = await allocatePorts(['postgres', 'minio', 'minioConsole'], signal)
    const credentials = JSON.parse(await readFile(join(dataDir, 'test-login'), 'utf8'))
    const launch = async (name, ...args) => {
      const child = await group.launch(name, ...args)
      if (name === 'postgres' && role === 'second') await writeFile(join(dataDir, 'second.attempt'), String(child.pid))
      return child
    }
    const { queryStatus } = await startData({ payloadDir, dataDir, ports, credentials, signal, ...group, launch })
    if (role === 'first') {
      execFileSync(join(payloadDir, 'data/postgres/bin/psql'), ['-X', '-qc',
        "CREATE TABLE takeover_test(value text); INSERT INTO takeover_test VALUES ('survived')"], {
        env: { PGHOST: '127.0.0.1', PGPORT: String(ports.postgres), PGUSER: 'huly', PGDATABASE: 'huly', PGPASSWORD: credentials.postgresPassword } })
      const checkpoint = await queryStatus("SELECT pid FROM pg_stat_activity WHERE backend_type='checkpointer'")
      await writeFile(join(dataDir, 'first.ready'), checkpoint)
      await queryStatus('SELECT pg_sleep(180)')
    } else {
      await writeFile(join(dataDir, 'second.ready'), await queryStatus('SELECT value FROM takeover_test'))
    }
    await new Promise(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', resolve, { once: true }) })
  } finally { await stop() }
}

async function read(path) {
  try { return await readFile(path, 'utf8') } catch (e) { if (e.code !== 'ENOENT') throw e }
}
async function until(check) {
  for (let i = 0; i < 1200; i++) { const value = await check(); if (value) return value; await delay(50) }
  throw new Error('Timed out waiting for ' + String(check))
}
async function processes(test) {
  const found = []
  for (const p of await readdir('/proc')) {
    if (/^[0-9]+$/.test(p) && test((await read('/proc/' + p + '/cmdline') ?? '').split('\0'))) found.push(Number(p))
  }
  return found
}
async function test() {
  const dataDir = await mkdtemp(join(tmpdir(), 'huly-pg-takeover-'))
  const key = () => randomBytes(20).toString('hex')
  await writeFile(join(dataDir, 'test-login'), JSON.stringify({ postgresPassword: key(), minioAccess: 'huly-test', minioSecret: key() }), { mode: 0o600 })
  const owners = []
  const stopped = new Set()
  function freeze(pid) { process.kill(pid, 'SIGSTOP'); stopped.add(pid) }
  function resume(pid) { process.kill(pid, 'SIGCONT'); stopped.delete(pid) }
  async function termPending(pid) {
    const status = await read('/proc/' + pid + '/status')
    return [...(status ?? '').matchAll(/^(?:SigPnd|ShdPnd):\s*(\w+)/gm)].some(m => (BigInt('0x' + m[1]) & (1n << 14n)) !== 0n)
  }
  function launch(role) {
    const owner = spawn(process.execPath, [process.argv[1], payloadDir, dataDir, role], { stdio: 'inherit' })
    owners.push(owner)
    return owner
  }
  async function end(owner, signal) {
    if (owner.exitCode !== null || owner.signalCode !== null) return
    const exit = once(owner, 'exit')
    owner.kill(signal)
    await exit
  }
  try {
    const interrupted = launch('first')
    // PG_VERSION already exists in initdb's staging cluster, but it must not be published.
    const initializations = () => processes(args => args[0] === join(payloadDir, 'data/postgres/bin/initdb') && args.some(v => v.startsWith(dataDir + '/initdb-')))
    const initPid = await until(async () => {
      for (const f of await readdir(dataDir)) {
        if (f.startsWith('initdb-') && await read(join(dataDir, f, 'cluster/PG_VERSION'))) return (await initializations())[0]
      }
    })
    freeze(initPid)
    await end(interrupted, 'SIGKILL')
    await until(() => termPending(initPid))
    resume(initPid)
    await until(async () => !(await initializations()).length)
    assert.equal(await read(join(dataDir, 'postgres/PG_VERSION')), undefined)
    const first = launch('first')
    const checkpoint = Number(await until(() => read(join(dataDir, 'first.ready'))))
    assert.ok(Number.isSafeInteger(checkpoint) && checkpoint > 1)
    const psqlPid = await until(async () => {
      for (const pid of await processes(args => args[0] === join(payloadDir, 'data/postgres/bin/psql'))) {
        if (new RegExp('^PPid:\\s+' + first.pid + '$', 'm').test(await read('/proc/' + pid + '/status') ?? '')) return pid
      }
    })
    freeze(psqlPid)
    // Delay this fixture's shutdown checkpoint so the successor definitely races the outgoing postmaster.
    freeze(checkpoint)
    await end(first, 'SIGKILL')
    await until(() => termPending(psqlPid))
    resume(psqlPid)
    const pglog = join(dataDir, 'logs/postgres.log'), pidFile = join(dataDir, 'postgres/postmaster.pid')
    await until(async () => (await read(pglog))?.includes('received fast shutdown request'))
    const oldPid = (await read(pidFile)).split('\n')[0]
    const second = launch('second')
    await until(() => read(join(dataDir, 'second.attempt')))
    await delay(1000)
    assert.equal(second.exitCode, null, 'successor exited before the outgoing checkpoint finished; ' + await read(pglog))
    assert.equal((await read(pidFile)).split('\n')[0], oldPid, 'active postmaster.pid was replaced')
    resume(checkpoint)
    assert.equal(await until(async () => {
      assert.equal(second.exitCode, null, 'successor failed; ' + await read(pglog))
      return read(join(dataDir, 'second.ready'))
    }), 'survived')
    await end(second, 'SIGTERM')
    console.log('PASS: interrupted initdb remained unpublished; parent-only SIGKILL, delayed fast checkpoint, safe takeover and committed row readback')
  } finally {
    for (const pid of stopped) resume(pid)
    await Promise.all(owners.map(child => end(child, 'SIGTERM')))
    await rm(dataDir, { recursive: true, force: true })
  }
}
if (mode) await controller(dir, mode)
else await test()
