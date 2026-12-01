import { setTimeout as sleep } from 'node:timers/promises'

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

export async function workspaceState(queryStatus) {
  const [active, pending] = (await queryStatus(stateQuery)).split('|')
  if (!['t','f'].includes(active) || !['t','f'].includes(pending)) throw new Error('Invalid workspace status response')
  return { active: active === 't', pending: pending === 't' }
}

export async function watchWorkspaces({ queryStatus, demand, signal }) {
  while (!signal.aborted) {
    const { active, pending } = await workspaceState(queryStatus)
    if (pending) {
      await demand.wake('workspace')
    } else {
      await demand.rest('workspace')
      if (active) await demand.wake('fulltext')
    }
    await sleep(active && !pending ? 3000 : 1200, undefined, { signal })
  }
}
