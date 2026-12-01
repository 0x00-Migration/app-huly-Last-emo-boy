// Run from a directory with the pinned CLI package linked as acdev (bun link
// acdev). The PID belongs to an existing Dopame developer desktop; Huly must
// be installed via the delivered .acde package, not passed as a dev project.
import { Acde, expect } from 'acdev/driver'
import { exerciseHuly } from './scenario.mjs'

const session = process.argv[2] === 'vm' ? 'vm' : Number(process.argv[2])
if (session !== 'vm' && (!Number.isSafeInteger(session) || session < 1))
  throw new Error('Usage: bun installed.mjs <desktop session PID|vm>')
const acdev = await Acde.attach({ session })
const already = (await acdev.windows()).find(window => window.app === 'huly')
const app = already ? acdev.window({ id: already.id }) : await acdev.open('huly')
try {
  await exerciseHuly({ acdev, app, expect })
} catch (error) {
  console.error('Huly native windows:', await acdev.snapshot())
  await app.screenshot({ path: 'huly-failure.png' })
  throw error
}
