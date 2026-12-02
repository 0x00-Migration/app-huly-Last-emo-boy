import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rendererHeadroom, workspaceObserver, watchWorkspaces } from '../../runtime/workspace-demand.mjs'

const timeout = () => Error('psql exited 2: psql: error: connection to server at "127.0.0.1", port 30200 failed: timeout expired')

test('one stalled PostgreSQL connection neither retires the worker nor wakes the index; clients share the recovering probe', {timeout:5000}, async () => {
  const controller = new AbortController(), { signal } = controller
  const retry = Promise.withResolvers(), retried = Promise.withResolvers(), actions = []
  let count = 0
  const observe = workspaceObserver(async () => {
    if (++count === 1) throw timeout()
    retried.resolve()
    return retry.promise
  }, signal)
  const demand = {
    rest: async name => actions.push('rest '+name),
    wake: async name => { actions.push('wake '+name); controller.abort() }
  }
  const monitor = watchWorkspaces({observe, demand, signal})
  const activation = observe()
  assert.equal(activation, observe())
  // Wait until the actual retry begins. No lifecycle action can be made from the timed-out sample.
  await retried.promise
  assert.equal(count, 2); assert.deepEqual(actions, [])
  retry.resolve('f|t')
  assert.deepEqual(await activation, {active:false, pending:true})
  await assert.rejects(monitor, {name:'AbortError'})
  assert.deepEqual(actions, ['wake workspace'])
})

test('schema or authentication failures remain fatal and an aborted retry does not spawn another probe', async () => {
  for (const error of [Error('psql exited 3: ERROR: relation is missing'),Error('psql exited 2: password authentication failed')]) {
    const observe = workspaceObserver(async () => {throw error}, new AbortController().signal)
    await assert.rejects(observe(), e => e === error)
  }
  const controller = new AbortController(), started = Promise.withResolvers()
  let count = 0
  const observe = workspaceObserver(async () => { count++; started.resolve(); throw timeout() }, controller.signal)
  const retrying = observe()
  await started.promise
  controller.abort()
  await assert.rejects(retrying, {name:'AbortError'})
  assert.equal(count,1)
})

test('a search which outlives the start of an import is reconsidered once it becomes idle', async () => {
  const controller = new AbortController(), events = []
  let n = 0, inSearch = true
  const observe = async () => ({active:true, pending:++n <= 2})
  const demand = {
    rest:async name => events.push('rest '+name),
    wake:async name => {
      events.push('wake '+name)
      if (name === 'workspace') inSearch = false
      if (name === 'fulltext') controller.abort()
    }
  }
  await assert.rejects(watchWorkspaces({observe,demand,signal:controller.signal,
    restIdleIndex:async () => events.push(inSearch ? 'keep live search' : 'retire idle index')}),{name:'AbortError'})
  assert.deepEqual(events,['keep live search','wake workspace','retire idle index','wake workspace','rest workspace','wake fulltext'])
})

test('background index resumes after the real interactive service becomes ready', async () => {
  const controller = new AbortController(), events = []
  let warming = true
  const demand = {rest:async () => {}, wake:async name => { events.push(name); controller.abort() }}
  await assert.rejects(watchWorkspaces({observe:async () => ({active:true,pending:false}),demand,signal:controller.signal,
    yieldBackground:async () => warming,restIdleIndex:async () => { events.push('cold service'); warming = false }}),{name:'AbortError'})
  assert.deepEqual(events,['cold service','fulltext'])
})

test('only the owning native renderer can pause background indexing, and recovery has headroom', async () => {
  let name = 'acdes', mib = 380
  const probe = rendererHeadroom(async () => 'Name:\t'+name+'\nRssAnon:\t'+(mib*1024)+' kB\n')
  assert.equal(await probe(),false)
  mib=564; assert.equal(await probe(),true)
  mib=380; assert.equal(await probe(),true)
  mib=330; assert.equal(await probe(),false)
  name='node'; mib=600; assert.equal(await probe(),false)
  const absent = rendererHeadroom(async () => { throw Object.assign(Error('no proc'),{code:'ENOENT'}) })
  assert.equal(await absent(),false)
})
