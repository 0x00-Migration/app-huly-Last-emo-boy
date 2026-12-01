/* Run under Linux with the staged Node; checks the genuine upstream client and
   its native converters without requiring PostgreSQL, Kafka or Elasticsearch. */
import assert from 'node:assert/strict'
import { verifyPulse } from './huly-pulse-smoke.mjs'
import { spawn } from 'node:child_process'
import { execFile } from 'node:child_process'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const stage = resolve(process.argv[2]); const launch = JSON.parse(await readFile(join(stage,'huly/launch.json')))
assert.deepEqual(Object.keys(launch).sort(), ['account','collaborator','front','fulltext','kvs','pulse','rekoni','stats','transactor','workspace'])
for (const [name, svc] of Object.entries(launch)) {
  if (!['kvs','pulse'].includes(name)) await exec(join(stage,svc.command), ['--check','bundle.js'], {cwd:join(stage,svc.cwd)})
}
await verifyPulse(stage, launch.pulse)
const dir = await mkdtemp(join(tmpdir(),'huly-front-'))
const port = Number(process.env.HULY_SMOKE_PORT || 21878)
const front = launch.front
const config = {
  SERVER_PORT: String(port), SERVER_SECRET: 'offline-payload-test',
  PULSE_URL: 'http://acde.local/_pulse', ACCOUNTS_URL: '/_accounts', UPLOAD_URL: '/files', GMAIL_URL: '/_gmail', CALENDAR_URL: '/_calendar',
  TELEGRAM_URL: '/_telegram', REKONI_URL: '/_rekoni', COLLABORATOR_URL: '/_collaborator',
  STORAGE_CONFIG: 'minio|127.0.0.1:9000?accessKey=fixture&secretKey=fixture',
  PUBLIC_DIR: join(stage, front.cwd), NODE_ENV: 'production'
}
const child = spawn(join(stage,front.command), [join(stage,front.cwd,'bundle.js')], {cwd:dir, env:{...process.env,...config}, stdio:['ignore','inherit','inherit']})
try {
  let page
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error('Huly front exited before it served any assets: '+child.exitCode)
    try {page = await fetch('http://127.0.0.1:'+port); break} catch { await delay(200) }
  }
  assert.ok(page?.ok, 'Huly front did not serve /')
  const origin = new URL(page.url)
  const html = await page.text(); const script = /<script\b[^>]*\bsrc="([^"]+)"/.exec(html)?.[1]
  assert.ok(script, 'client entrypoint missing')
  const js = await fetch(new URL(script,origin)); assert.ok(js.ok); assert.ok((await js.text()).length>2000)
  const branding = await (await fetch(new URL('/branding.json',origin))).json()
  assert.equal(branding['acde.local'].title,'Huly'); assert.deepEqual(branding['acde.local'],branding['huly.local:8087'])
  const cfg = await (await fetch(new URL('/config.json',origin))).json()
  assert.equal(cfg.ACCOUNTS_URL,'/_accounts'); assert.equal(cfg.VERSION,'0.7.426'); assert.equal(cfg.PULSE_URL, 'http://acde.local/_pulse')
  await exec(join(stage,launch.rekoni.command), ['-e', "require('node:child_process').execFileSync('pdftotext',['-v']); console.log(require('node:child_process').execFileSync('unrtf',['--html'],{input:'{\\\\rtf1\\\\ansi HulyProbe}'}).toString().includes('HulyProbe') || process.exit(1))"])
  console.log('HulyPulse status and authenticated WebSocket, Huly client, configuration, branding and converters passed')
} finally {
  child.kill('SIGTERM')
  await rm(dir, {recursive:true,force:true})
}
