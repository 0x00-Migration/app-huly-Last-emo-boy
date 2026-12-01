// Run from a directory with the pinned CLI package linked as acdev (bun link
// acdev). The PID belongs to an existing Dopame developer desktop; Huly must
// be installed via the delivered .acde package, not passed as a dev project.
import { Acde, expect } from 'acdev/driver'
import { exerciseHuly } from './scenario.mjs'

const pid = Number(process.argv[2])
if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Usage: bun installed.mjs <acdev desktop session PID>')
const acdev = await Acde.attach({ session: pid })
const already = (await acdev.windows()).find(window => window.app === 'huly')
const app = already ? acdev.window({ id: already.id }) : await acdev.open('huly')
try {
  await exerciseHuly({ acdev, app, expect })
} catch (error) {
  console.error('Huly native windows:', await acdev.snapshot())
  await app.screenshot({ path: 'huly-failure.png' })
  throw error
}
