import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { activationSockets, demandProcesses } from '../../runtime/activation.mjs'
import { allocatePorts, processGroup } from '../../runtime/stack-process.mjs'

const processLib = new URL('../../runtime/stack-process.mjs', import.meta.url).href

test('two queued clients reach one real process, and a retired process is replaced on request', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'huly-demand-test-'))
  const controller = new AbortController(), signal = controller.signal
  const failure = error => controller.abort(error)
  const group = await processGroup(dir, signal, failure)
  const ports = await allocatePorts(['stats','rekoni','collaborator','fulltext'], signal)
  const children = []
  const demand = demandProcesses(async name => {
    children.push(await group.launch(name, process.execPath, ['-e',
      "require('node:net').createServer(s => s.on('error', () => {}).pipe(s)).listen(+process.argv[1], '127.0.0.1')", String(ports[name])], { cwd: dir }))
    await group.waitForPort(name, ports[name])
  }, group.retire)
  const sockets = await activationSockets({ ports, demand, signal, fail: failure })
  t.after(async () => { controller.abort(); await Promise.all([sockets.stop(), group.stop()]); await rm(dir, {recursive:true,force:true}) })
  async function echo(word) {
    const client = createConnection(sockets.serviceSockets.collaborator)
    try {
      const answer = once(client, 'data', { signal: AbortSignal.timeout(5000) })
      client.write(word)
      assert.equal((await answer)[0].toString(), word)
    } finally { client.destroy() }
  }
  await Promise.all([echo('window A'), echo('window B')])
  assert.equal(children.length, 1)
  assert.equal(demand.active('collaborator'), true)
  await demand.rest('collaborator')
  await echo('reopen')
  assert.equal(children.length, 2)
  assert.notEqual(children[0].pid, children[1].pid)
  assert.equal(signal.aborted, false)
})

test('an open desktop front stream stays connected past the idle deadline', { timeout:12000 }, async t => {
  const controller = new AbortController(), signal = controller.signal
  const ports = await allocatePorts(['stats','rekoni','collaborator','fulltext','front'], signal)
  const real = createServer(peer => peer.on('error', () => {}).pipe(peer))
  real.listen(ports.front, '127.0.0.1'); await once(real, 'listening')
  const demand = demandProcesses(async () => {}, async () => {})
  const activation = await activationSockets({ports, signal, demand, activateFront:true, fail:e => controller.abort(e)})
  const stream = createConnection(activation.serviceSockets.front)
  t.after(async () => { stream.destroy(); controller.abort(); await activation.stop(); real.close() })
  for (const [wait, packet] of [[0,'first bytes'],[5500,'remaining bytes']]) {
    await delay(wait)
    const reply = once(stream,'data',{signal:AbortSignal.timeout(2000)})
    stream.write(packet)
    assert.equal((await reply)[0].toString(),packet)
    assert.equal(demand.active('front'),true)
  }
})

if (process.platform === 'linux') test('Linux kills the managed service if just its supervisor is killed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'huly-parent-test-'))
  t.after(() => rm(dir, {recursive:true, force:true}))
  const supervisor = fork('unused', [], { execArgv: ['--input-type=module','--eval',
    `import { allocatePorts, processGroup } from ${JSON.stringify(processLib)}
    const signal = new AbortController().signal
    const p = await processGroup(${JSON.stringify(dir)}, signal, () => process.exit(1))
    const { echo } = await allocatePorts(['echo'], signal)
    const child = await p.launch('echo', process.execPath, ['-e', "require('node:net').createServer().listen("+echo+", '127.0.0.1')"], {cwd:${JSON.stringify(dir)}})
    await p.waitForPort('echo', echo)
    process.send({port: echo, child: child.pid})`], stdio: ['ignore','ignore','inherit','ipc'] })
  const [{port, child}] = await once(supervisor, 'message', {signal:AbortSignal.timeout(10000)})
  t.after(() => { try { process.kill(child, 'SIGKILL') } catch (e) { if (e.code !== 'ESRCH') throw e } })
  supervisor.kill('SIGKILL')
  let closed = false
  for (let i = 0; i < 40; i++) {
    const s = createConnection({host:'127.0.0.1',port})
    try { await once(s,'connect') } catch (e) { if (e.code !== 'ECONNREFUSED') throw e; closed = true; break }
    finally { s.destroy() }
    await delay(50)
  }
  assert.ok(closed, 'child listener survived the supervisor')
})

test('one failed cold start is isolated, cleans its child, and a new request can start the service', {timeout:10000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'huly-recovery-'))
  const ctrl = new AbortController(), signal = ctrl.signal
  const group = await processGroup(dir,signal,e => ctrl.abort(e))
  const ports = await allocatePorts(['account','front','stats','rekoni','collaborator','fulltext'],signal)
  const echo = "require('node:net').createServer(s=>s.on('error',()=>{}).pipe(s)).listen(+process.argv[1],'127.0.0.1')"
  const errors = []
  let attempts = 0
  const demand = demandProcesses(async name => {
    const first = ++attempts === 1
    const program = first ? "require('fs').writeFileSync('cold-pid',String(process.pid));setInterval(()=>{},1000)" : "require('fs').writeFileSync('front-pid',String(process.pid));"+echo
    await group.start(name,process.execPath,['-e',program,String(ports[name])],{
      cwd:dir, onFailure:e => { errors.push(e); demand.lost(name) }
    },ports[name],first ? 600 : 3500)
  }, group.retire)
  const activation = await activationSockets({ports,demand,signal,activateFront:true,fail:e => ctrl.abort(e)})
  t.after(async () => { ctrl.abort();await activation.stop();await group.stop();await rm(dir,{recursive:true,force:true}) })
  await group.start('account',process.execPath,['-e',echo,String(ports.account)],{cwd:dir},ports.account)
  const live = createConnection(ports.account,'127.0.0.1')
  t.after(() => live.destroy())
  const exchange = async (peer,word) => {
    const response=once(peer,'data',{signal:AbortSignal.timeout(3500)})
    peer.write(word);assert.equal((await response)[0].toString(),word)
  }
  await exchange(live,'session-before')
  const failCold = async () => {
    const peer=createConnection(activation.serviceSockets.front)
    // A real peer closing without response makes node:http return ECONNRESET/502 at the gateway.
    peer.on('error',()=>{})
    const ended=once(peer,'close')
    peer.write('request')
    try { await ended } catch(e) { if (e.code !== 'ECONNRESET') throw e }
  }
  await Promise.all([failCold(), failCold()])
  assert.equal(errors.length,1);assert.match(errors[0].message,/did not become ready/)
  assert.equal(attempts,1);assert.equal(signal.aborted,false)
  const neverReady=Number(await readFile(join(dir,'cold-pid'),'utf8'))
  assert.throws(()=>process.kill(neverReady,0),{code:'ESRCH'})
  await exchange(live,'session-after-failure')
  const repaired=createConnection(activation.serviceSockets.front)
  try { await exchange(repaired,'recovered');assert.equal(attempts,2) } finally {repaired.destroy()}
  await exchange(live,'session-after-recovery')
  process.kill(Number(await readFile(join(dir,'front-pid'),'utf8')), 'SIGKILL')
  const deadline=Date.now()+2000
  while(errors.length<2 && Date.now()<deadline) await delay(20)
  assert.equal(errors.length,2);assert.match(errors[1].message,/front stopped/)
  assert.equal(signal.aborted,false)
  const restarted=createConnection(activation.serviceSockets.front)
  try { await exchange(restarted,'after crash');assert.equal(attempts,3) } finally {restarted.destroy()}
  await exchange(live,'same-session-after-crash')
})

test('workspace import yields the idle indexer but not a live search; the next search reopens it', async t => {
  const controller = new AbortController(), { signal } = controller
  const ports = await allocatePorts(['stats','rekoni','collaborator','fulltext'], signal)
  const changes = []
  const demand = demandProcesses(async name => changes.push('start '+name), async name => changes.push('stop '+name))
  const service = createServer(peer => peer.on('error', () => {}).pipe(peer))
  service.listen(ports.fulltext, '127.0.0.1'); await once(service,'listening')
  const activation = await activationSockets({ports, signal, demand, fail:e => controller.abort(e)})
  t.after(async () => { controller.abort(); await activation.stop(); service.close() })
  const connect = () => createConnection(activation.serviceSockets.fulltext)
  const ask = async peer => {
    const response = once(peer, 'data', {signal:AbortSignal.timeout(3000)})
    peer.write('find the issue')
    assert.equal((await response)[0].toString(), 'find the issue')
  }
  await demand.wake('fulltext')
  await activation.restIdleIndex()
  assert.equal(demand.active('fulltext'), false)
  const search = connect()
  try { await ask(search); await activation.restIdleIndex(); await ask(search) }
  finally { search.destroy() }
  assert.deepEqual(changes, ['start fulltext','stop fulltext','start fulltext'])
})

test('interactive cold start includes the queued launch and ends on readiness or failure', async () => {
  const ready = Promise.withResolvers()
  const demand = demandProcesses(name => name === 'front' ? ready.promise : Promise.reject(Error('cannot start')), async () => {})
  const first = demand.wake('front')
  assert.equal(demand.starting('front'), true)
  ready.resolve(); await first
  assert.equal(demand.starting('front'), false)
  const bad = demand.wake('collaborator')
  assert.equal(demand.starting('collaborator'), true)
  await assert.rejects(bad,/cannot start/)
  assert.equal(demand.starting('collaborator'), false)
})
