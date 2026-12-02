// Exercise the genuine v0.7.426 transactor protocol, collaborator RPC and fulltext consumer
// with a newly authenticated user. The search assertion matches the actual issue ID, not a title substring.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { request } from 'node:http'
import { frontGet, waitForFrontIdle } from './front-client.mjs'
import { setTimeout as sleep } from 'node:timers/promises'

async function client(url, signal) {
  const socket = new WebSocket(url)
  socket.binaryType = 'arraybuffer'
  await once(socket, 'open', { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) })
  let sequence = 0, pong
  const pending = new Map()
  socket.onmessage = event => {
    const message = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString()
    if (message === 'ping') return socket.send('ping')
    if (message === 'pong!') { pong?.(); return }
    const frame = JSON.parse(message)
    for (const r of Array.isArray(frame) ? frame : [frame]) {
      const item = pending.get(r.id)
      if (!item) continue
      if (r.chunk) { item.parts[r.chunk.index] = r.result; if (!r.chunk.final) continue }
      clearTimeout(item.timer); pending.delete(r.id)
      if (r.error) item.reject(Error(item.method + ': ' + JSON.stringify(r.error)))
      else item.resolve(r.chunk ? item.parts.flat() : r.result)
    }
  }
  socket.onclose = () => {
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(Error('Lost connection during ' + item.method)) }
    pending.clear()
  }
  function call(method, params) {
    const id = method === 'hello' ? -1 : ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(Error(method + ' timed out')) }, 35000)
      pending.set(id, {method, resolve, reject, timer, parts:[]})
      socket.send(JSON.stringify({id, method, params, ...(id === -1 ? {binary:false, compression:false} : {})}))
    })
  }
  function ping() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('No Huly pong')), 10000)
      pong = () => { clearTimeout(timer); pong = undefined; resolve() }
      socket.send('ping')
    })
  }
  return { call, ping, close:() => socket.close() }
}

function collaborator(socketPath, document, token, method, payload, signal) {
  return new Promise((resolve, reject) => {
    const req = request({socketPath, path:'/rpc/'+encodeURIComponent(document), method:'POST',
      headers:{authorization:'Bearer '+token,'content-type':'application/json'}, signal:AbortSignal.any([signal,AbortSignal.timeout(30000)])}, response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { body += chunk })
      response.on('error', reject)
      response.once('end', () => {
        try {
          const result = JSON.parse(body)
          if (response.statusCode !== 200) throw Error(method + ' failed: ' + (result.error ?? response.statusCode))
          resolve(result)
        } catch (e) { reject(e) }
      })
    })
    req.once('error', reject)
    req.end(JSON.stringify({method,payload}))
  })
}

export async function exerciseWorkspace({stack, login, selected, signal, setPhase}) {
  const { call, ping, close } = await client(stack.services.transactor.replace(/^http/,'ws') + '/' + selected.token + '?sessionId=' + randomUUID(), signal)
  try {
    assert.equal(await call('hello',[]), 'hello')
    const data = await call('loadModel',[0]), model = data.transactions ?? data
    assert.ok(model.length > 0)
    console.log('Authenticated transactor returned', model.length, 'model transactions')
    const docs = result => Array.isArray(result) ? result : result.docs ?? result.value
    const find = async (cls, q) => docs(await call('findAll', [cls, q, {limit:1}]))[0]
    const status = await find('tracker:class:IssueStatus',{})
    assert.ok(status?._id)
    const id = () => randomUUID().replaceAll('-','').slice(0,24)
    const project = id(), issue = id(), identifier = 'DP' + issue.slice(0,5).toUpperCase()
    const term = 'heliotrope' + issue.slice(0,8).replace(/\d/g, n => String.fromCharCode(97 + Number(n)))
    const tx = (objectClass, objectSpace, objectId, attributes, attachment = {}) => ({
      _id:id(), _class:'core:class:TxCreateDoc', space:'core:space:Tx', objectClass, objectSpace, objectId,
      modifiedOn:Date.now(), modifiedBy:login.socialId, createdBy:login.socialId, attributes, ...attachment
    })
    setPhase('tracker')
    await call('tx',[tx('tracker:class:Project','core:space:Space',project,{
      name:'Resource test '+identifier, description:'', private:false, members:[login.account], owners:[login.account],
      archived:false, autoJoin:false, identifier, sequence:0, defaultIssueStatus:status._id, defaultTimeReportDay:'PreviousWorkDay'
    })])
    assert.equal((await find('tracker:class:Project',{_id:project})).identifier, identifier)
    const issueClass = 'tracker:class:Issue', title = 'Review the '+term+' schedule'
    await call('tx',[tx(issueClass,project,issue,{
      title, status:status._id, description:null, number:1, kind:'tracker:taskTypes:Issue', identifier:identifier+'-1',
      priority:1, assignee:null, component:null, estimation:0, remainingTime:0, reportedTime:0, reports:0,
      subIssues:0, parents:[], childInfo:[], dueDate:null, rank:''
    }, {collection:'issues', attachedTo:project, attachedToClass:'tracker:class:Project'})])
    assert.equal((await find(issueClass,{_id:issue})).title, title)
    // Immediately enter collaboration and search. Sleeping here would hide the original
    // provisioning/interactive memory overlap and loss of events before the first consumer joins.
    setPhase('collaborate-search')
    const doc = [selected.workspace, issueClass, issue, 'description'].join('|')
    const rpc = (method, payload) => collaborator(stack.serviceSockets.collaborator, doc, selected.token, method, payload, signal)
    const passage = 'Document for '+identifier
    const markup = JSON.stringify({type:'doc',content:[{type:'paragraph',content:[{type:'text',text:passage}]}]})
    const {content} = await rpc('createContent',{content:{description:markup}})
    assert.ok(content.description)
    const read = await rpc('getContent',{source:content.description})
    assert.equal(JSON.parse(read.content.description).content[0].content[0].text, passage)
    // The first front process is idle by now. A fresh process must accept the same
    // authenticated workspace token, stream the stored blob, and serve an SPA route.
    const blob = await frontGet(stack, '/files?file='+encodeURIComponent(content.description), {authorization:'Bearer '+selected.token})
    assert.equal(blob.status,200); assert.ok(blob.body.includes(Buffer.from(passage)))
    const range = await frontGet(stack, '/files?file='+encodeURIComponent(content.description), {authorization:'Bearer '+selected.token,range:'bytes=0-9'})
    assert.equal(range.status,206); assert.deepEqual(range.body,blob.body.subarray(0,10))
    const spa = await frontGet(stack,'/workbench/'+selected.workspace)
    assert.equal(spa.status,200); assert.match(spa.body.toString(), /<script/)
    const deadline = Date.now() + 120000
    for (;;) {
      const result = await call('searchFulltext',[{query:term,classes:[issueClass]},{limit:25}])
      if (result.docs?.some(hit => (hit.id ?? hit.doc?._id) === issue)) break
      if (Date.now() > deadline) throw Error('Huly search did not return issue '+identifier+'-1')
      await sleep(1200,undefined,{signal})
    }
    async function verifyEdit(label) {
      const priority = label === 'file-open' ? 2 : 3, start = performance.now()
      await ping()
      const pingMs = Math.round(performance.now() - start), write = performance.now()
      await call('tx',[{_id:id(),_class:'core:class:TxUpdateDoc',space:'core:space:Tx',objectClass:issueClass,
        objectSpace:project,objectId:issue,modifiedOn:Date.now(),modifiedBy:login.socialId,operations:{priority}}])
      const ackMs = Math.round(performance.now() - write)
      assert.equal((await find(issueClass,{_id:issue})).priority, priority)
      console.log('Authenticated workbench',label, 'ping',pingMs,'ms, issue update ACK',ackMs,'ms')
    }
    await verifyEdit('file-open')
    await waitForFrontIdle(stack,signal)
    setPhase('workbench-idle-front')
    await verifyEdit('front-asleep')
    console.log('Collaborator stored/read issue markup; Huly search returned', identifier+'-1', 'by its unique text.')
  } finally { close() }
}

export async function checkSampleAttachment(stack, workspace, signal) {
  const {call, close} = await client(stack.services.transactor.replace(/^http/,'ws') + '/' + workspace.token + '?sessionId=' + randomUUID(), signal)
  try {
    await call('hello',[])
    const found = await call('findAll',['attachment:class:Attachment',{name:'create-document.gif'},{limit:1}])
    const [attachment] = Array.isArray(found) ? found : found.docs ?? found.value
    assert.ok(attachment?.file, 'Demo importer must preserve the original tutorial GIF')
    const file = await frontGet(stack,'/files?file='+encodeURIComponent(attachment.file),{authorization:'Bearer '+workspace.token})
    assert.equal(file.status,200)
    assert.equal(file.body.length,attachment.size)
    assert.match(file.body.subarray(0,6).toString(),/^GIF8[79]a$/)
    console.log('Second workspace opened with its original tutorial attachment:',file.body.length,'bytes')
  } finally { close() }
}
