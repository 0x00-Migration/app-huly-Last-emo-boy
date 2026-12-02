import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { frontGet } from './front-client.mjs'
import { exerciseWorkspace, checkSampleAttachment } from './workspace-use.mjs'
import { startStack } from '../../runtime/stack.mjs'
// Run inside an unprivileged Linux x86_64 container, with the extracted package and its
// profile on disk. The two command-line paths are the payload root and a disposable data root.
const [payloadRoot, scratchRoot] = process.argv.slice(2)
if (!payloadRoot || !scratchRoot) throw new Error('Usage: node tests/runtime/resources.mjs PAYLOAD_ROOT SCRATCH_ROOT')
const payloadDir = resolve(payloadRoot)
const dataDir = await mkdtemp(join(resolve(scratchRoot), 'huly-budget-'))
const cgroup = async name => (await readFile('/sys/fs/cgroup/' + name, 'utf8')).trim()
const counters = text => Object.fromEntries(text.split('\n').map(line => {
  const [key, value] = line.split(' '); return [key, Number(value)]
}))
assert.equal(await cgroup('memory.max'), '1073741824', 'resource test requires --memory=1g')
assert.equal(await cgroup('pids.max'), '256', 'resource test requires --pids-limit=256')
const initialEvents = counters(await cgroup('memory.events'))
let phase = 'startup', peaks = {}
async function sample() {
  const at = phase
  const [raw, current, pids] = await Promise.all([cgroup('memory.stat'), cgroup('memory.current'), cgroup('pids.current')])
  const stat = counters(raw)
  const point = peaks[at] ??= { anonMaxMB: 0, fileMaxMB: 0, shmemMaxMB: 0, totalMaxMB: 0, tasksMax: 0 }
  for (const [key,v] of Object.entries({anonMaxMB:stat.anon, fileMaxMB:stat.file, shmemMaxMB:stat.shmem, totalMaxMB:Number(current)})) {
    point[key] = Math.max(point[key], Math.ceil(v / 1048576))
  }
  point.tasksMax = Math.max(point.tasksMax, Number(pids))
}
const sampler = setInterval(() => { void sample() }, 300)
sampler.unref()
process.on('exit', () => console.info('Huly cgroup per-phase peaks', JSON.stringify(peaks)))
const marker = randomUUID().slice(0,8), email = marker + '@example.invalid', password = randomUUID()
const c = new AbortController()
process.on('SIGTERM', () => c.abort())
const stack = await startStack({payloadDir, dataDir, activateFront:true,
  publicOrigin:'http://acde.local', redpandaBrokers:process.env.HULY_REDPANDA_BROKERS ?? 'redpanda:9092', elasticsearchUrl:process.env.HULY_ELASTICSEARCH_URL ?? 'http://elasticsearch:9200',
  signal:c.signal, onFailure:e=>c.abort(e)})
async function rpc(method,params,token) {
 const response=await fetch(stack.services.account+'/', {method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},
   body:JSON.stringify({method,params}),signal:AbortSignal.any([c.signal,AbortSignal.timeout(20000)])})
 const body=await response.json()
 if(body.error || !response.ok)throw new Error(method + ' failed ' + JSON.stringify(body.error??{status:response.status}))
 return body.result
}
async function waitForWorkspace(token) {
 let status, last
 const limit=Date.now()+240000
 while(Date.now()<limit) {
   const result=await rpc('getWorkspaceInfo',{},token)
   status=result.status??result
   const state=status.mode + ':' + status.processingProgress
   if (last!==state) console.log('Workspace worker:',state)
   last=state
   if(status.mode==='active')break
   await delay(750,undefined,{signal:c.signal})
 }
 assert.equal(status.mode,'active')
}
try {
 phase='front-open'
 const page = await frontGet(stack,'/')
 assert.equal(page.status,200); assert.match(page.body.toString(), /<script/)
 const config = await frontGet(stack,'/config.json')
 assert.equal(config.status,200); assert.equal(JSON.parse(config.body).ACCOUNTS_URL,'http://acde.local/_accounts')
 phase='provision'
 const account=await rpc('signUp',{email,password,firstName:'Model',lastName:'Tester'})
 assert.ok(account.account && account.token)
 const workspace=await rpc('createWorkspace',{workspaceName:'Smoke workspace '+marker,configuration:{withDemoContent:false}},account.token)
 assert.equal(workspace.endpoint,'ws://acde.local/_transactor')
 console.log('Authentic account created and workspace queued')
 await waitForWorkspace(workspace.token)
 phase='workspace-open'
 const login=await rpc('login',{email,password})
 assert.equal(login.account,account.account)
 const selected=await rpc('selectWorkspace',{workspaceUrl:workspace.workspaceUrl,kind:'external',externalRegions:[]},login.token)
 assert.equal(selected.workspace,workspace.workspace)
 assert.equal(selected.endpoint,'ws://acde.local/_transactor')
 console.log('Authenticated account re-login and selectWorkspace succeeded')
 await exerciseWorkspace({stack, login, selected, signal:c.signal, setPhase:p => {phase = p}})
 // This path starts with an active workspace and an indexer which has served real searches.
 phase='second-workspace-demo'
 const otherAccount=await rpc('signUp',{email:'demo-'+email,password,firstName:'Sample',lastName:'Tester'})
 const sampleWorkspace=await rpc('createWorkspace',{workspaceName:'Demo workspace '+marker,configuration:{withDemoContent:true}},otherAccount.token)
 await waitForWorkspace(sampleWorkspace.token)
 const demo=await rpc('selectWorkspace',{workspaceUrl:sampleWorkspace.workspaceUrl,kind:'external',externalRegions:[]},otherAccount.token)
 await checkSampleAttachment(stack,demo,c.signal)
 await sample()
}finally{phase='stop';await stack.stop();clearInterval(sampler)}
const finalEvents=counters(await cgroup('memory.events'))
assert.equal(finalEvents.oom_kill, initialEvents.oom_kill, 'Linux killed a process while the Huly app was running')
console.info('cgroup: no process OOM kills; renderer memory is not part of this backend-only test.')
