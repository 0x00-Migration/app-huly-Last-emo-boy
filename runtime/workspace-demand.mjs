import { setTimeout as sleep } from 'node:timers/promises'
import { readFile } from 'node:fs/promises'

// Mirror the pinned account service's getPendingWorkspace modes without claiming work.
// Only upstream's workspace service changes state or runs migrations.
const stateQuery = String.raw`SELECT to_regclass('global_account.workspace_status') IS NOT NULL AS ready
\gset
\if :ready
SELECT
  EXISTS(SELECT 1 FROM global_account.workspace_status WHERE NOT coalesce(is_disabled,false) AND (mode IS NULL OR mode='active')),
  EXISTS(SELECT 1 FROM global_account.workspace_status WHERE
    mode IN ('pending-creation','creating','pending-deletion','deleting','pending-restore','restoring',
      'migration-backup','migration-pending-backup','migration-clean','migration-pending-clean',
      'archiving-pending-backup','archiving-backup','archiving-pending-clean','archiving-clean')
    OR (NOT coalesce(is_disabled,false) AND (mode='upgrading' OR
      ((mode IS NULL OR mode='active') AND (version_major,version_minor,version_patch)<(0,7,426)))));
\else
SELECT false,false;
\endif`

// Polling and service activation share one observation (including its backoff).
// A slow local PostgreSQL handshake says nothing about the worker's current state.
export function workspaceObserver(queryStatus, signal) {
  let inFlight
  async function read() {
    let backoff = 1200
    let retrying = false
    for (;;) {
      signal.throwIfAborted()
      let status
      try { status = await queryStatus(stateQuery) } catch (error) {
        signal.throwIfAborted()
        if (!/^psql exited 2:.*connection to server[\s\S]*timeout expired/m.test(error.message)) throw error
        if (!retrying) console.warn('Huly workspace status delayed: PostgreSQL connection timed out; retaining current services.')
        retrying = true
        await sleep(backoff, undefined, { signal })
        backoff = Math.min(backoff * 2, 15000)
        continue
      }
      const match = /^([tf])\|([tf])$/.exec(status)
      if (!match) throw new Error('Invalid workspace status response')
      if (retrying) console.info('Huly workspace status available again.')
      return { active: match[1] === 't', pending: match[2] === 't' }
    }
  }
  return () => inFlight ??= read().finally(() => { inFlight = undefined })
}

// The native renderer and backend share the desktop's 1 GiB window scope. Its
// anonymous pages cannot be reclaimed like the upstream bundle's file cache.
// Inspect only our own parent window; standalone acdev/CLI stacks are unchanged.
export function rendererHeadroom(read = () => readFile('/proc/'+process.ppid+'/status','utf8')) {
  let constrained = false
  return async () => {
    let status
    try { status = await read() }
    catch (error) {
      if (['ENOENT','EACCES','ENOTDIR','EPERM'].includes(error.code)) return false
      throw error
    }
    if (!/^Name:\s+acdes$/m.test(status)) return false
    const match = /^RssAnon:\s+(\d+) kB$/m.exec(status)
    if (!match) return false
    const anonMiB = Number(match[1]) / 1024
    // At 564 MiB the renderer plus account, transactor and index hit memory.max.
    // Leave room for a cold collaborator and avoid toggling near the threshold.
    const next = anonMiB >= (constrained ? 352 : 416)
    if (next !== constrained) console.info('Huly background index:', next ? 'yielding to native window' : 'resuming', Math.round(anonMiB)+' MiB renderer')
    return constrained = next
  }
}

export async function watchWorkspaces({ observe, demand, signal, restIdleIndex, yieldBackground }) {
  while (!signal.aborted) {
    const { active, pending } = await observe()
    if (pending) {
      // The transactor can wake the indexer once more to close the previous
      // workspace. Check on each sample: an open search stream still wins.
      await restIdleIndex?.()
      await demand.wake('workspace')
    } else {
      await demand.rest('workspace')
      if (active) {
        if (await yieldBackground?.()) await restIdleIndex()
        else await demand.wake('fulltext')
      }
    }
    await sleep(active && !pending ? 3000 : 1200, undefined, { signal })
  }
}
