// Run from a directory with the pinned CLI package linked as acdev (bun link
// acdev). The PID belongs to an existing Dopame developer desktop; Huly must
// be installed via the delivered .acde package, not passed as a dev project.
import { Acde, expect } from 'acdev/driver'
import { exerciseHuly } from './scenario.mjs'
import { GuestWindow, guestExpect } from './guest-window.mjs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

const session = process.argv[2] === 'vm' ? 'vm' : Number(process.argv[2])
if (session !== 'vm' && (!Number.isSafeInteger(session) || session < 1))
  throw new Error('Usage: bun installed.mjs <desktop session PID|vm>')
const acdev = await Acde.attach({ session })
const evidence = process.env.HULY_EVIDENCE_DIR
if (evidence) await mkdir(evidence, { recursive: true })
const capture = evidence && ((window, name) => window.screenshot({ path: join(evidence, name + '.png') }))
let app
try {
  if (session === 'vm') {
    app = await GuestWindow.first(acdev)
  } else {
    const already = (await acdev.windows()).find(window => window.app === 'huly')
    app = already ? acdev.window({ id: already.id }) : await acdev.open('huly', { timeout: 120_000 })
  }
  await exerciseHuly({ acdev, app, expect: session === 'vm' ? guestExpect : expect, capture })
} catch (error) {
  console.error('Huly native windows:', await acdev.snapshot())
  if (app) await app.screenshot({ path: 'huly-failure.png' })
  throw error
} finally {
  await acdev.close() // Disconnect the attached driver, leaving the native session running.
}
