import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startStack } from '../../runtime/stack.mjs'
// A clean, independent Huly installation; use dedicated onsite services, not a production cluster.
const [payload, redpandaBrokers, elasticsearchUrl] = process.argv.slice(2)
if (!payload || !redpandaBrokers || !elasticsearchUrl) throw Error('Usage: node tests/data/workspace.mjs <stage> <kafka host:port> <elastic URL>')
const dataDir = await mkdtemp(join(tmpdir(), 'huly-enter-'))
let passed = false
console.log('Isolated new Huly profile:', dataDir)
const marker = randomUUID().slice(0,8), email = marker + '@example.invalid', password = randomUUID()
const c = new AbortController()
process.on('SIGTERM', () => c.abort())
const stack = await startStack({payloadDir:resolve(payload), dataDir,
  publicOrigin:'http://acde.local', redpandaBrokers, elasticsearchUrl,
  signal:c.signal, onFailure:e=>c.abort(e)})
async function rpc(method,params,token) {
 const response=await fetch(stack.services.account+'/', {method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},
   body:JSON.stringify({method,params}),signal:AbortSignal.any([c.signal,AbortSignal.timeout(20000)])})
 const body=await response.json()
 if(body.error || !response.ok)throw new Error(method + ' failed ' + JSON.stringify(body.error??{status:response.status}))
 return body.result
}
try {
 const account=await rpc('signUp',{email,password,firstName:'Model',lastName:'Tester'})
 assert.ok(account.account && account.token)
 const workspace=await rpc('createWorkspace',{workspaceName:'Smoke workspace '+marker,configuration:{withDemoContent:false}},account.token)
 assert.equal(workspace.endpoint,'ws://acde.local/_transactor')
 console.log('Authentic account created and workspace queued')
 let status, last
 const limit=Date.now()+240000
 while(Date.now()<limit) {
   const result=await rpc('getWorkspaceInfo',{},workspace.token)
   status=result.status??result
   const state=status.mode + ':' + status.processingProgress
   if (last!==state) console.log('Workspace worker:',state)
   last=state
   if(status.mode==='active')break
   await delay(750,undefined,{signal:c.signal})
 }
 assert.equal(status.mode,'active')
 const login=await rpc('login',{email,password})
 assert.equal(login.account,account.account)
 const selected=await rpc('selectWorkspace',{workspaceUrl:workspace.workspaceUrl,kind:'external',externalRegions:[]},login.token)
 assert.equal(selected.workspace,workspace.workspace)
 assert.equal(selected.endpoint,'ws://acde.local/_transactor')
 console.log('Authenticated account re-login and selectWorkspace succeeded')
 const sock=new WebSocket(stack.services.transactor.replace(/^http/,'ws')+'/'+selected.token+'?sessionId='+randomUUID())
 sock.binaryType='arraybuffer'
 let complete=false,timer
 try {
   await new Promise((resolve,reject)=>{
     timer=setTimeout(()=>reject(Error('no model after transactor handshake')),45000)
     sock.onopen=()=>sock.send(JSON.stringify({id:-1,method:'hello',params:[],binary:false,compression:false}))
     sock.onerror=()=>reject(Error('transactor ws error'))
     sock.onclose=()=>{if(!complete)reject(Error('transactor closed before serving model'))}
     sock.onmessage=event=>{
       try {
         const reply=JSON.parse(typeof event.data==='string'?event.data:new TextDecoder().decode(event.data))
         if (reply.error) throw Error('transactor rpc error: '+JSON.stringify(reply.error))
         if (reply.id===-1 && reply.result==='hello') sock.send(JSON.stringify({id:1,method:'loadModel',params:[0]}))
         if (reply.id===1) {
           const txs=Array.isArray(reply.result)?reply.result:reply.result?.transactions
           assert.ok(txs?.length>0,'expected real upstream Huly model transactions, got '+Object.keys(reply).join(','))
           console.log('Authenticated transactor returned',txs.length,'model transactions')
           complete=true;resolve()
         }
       } catch(error){reject(error)}
     }
   })
 }finally{clearTimeout(timer);sock.close()}
 passed = true
}finally{
 await stack.stop()
 if (passed) await rm(dataDir,{recursive:true,force:true})
}
