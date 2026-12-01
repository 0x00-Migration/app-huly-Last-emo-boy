import { parentBound } from './parent-bound.mjs'
import { installSiteRoutes } from './site-network.mjs'
import { spawn, execFile } from 'node:child_process'
import { open, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// Huly upstream's Node services use http/net listen(port) (including Express, Koa and websockets).
// They must not inherit acdev's own listen preload, and native TCP listeners must stay on loopback.
const loopbackPreload = String.raw`
{
  const { Server } = require('node:net')
  const original = Server.prototype.listen
  Server.prototype.listen = function (...args) {
    if (typeof args[0] === 'object' && args[0] !== null && 'port' in args[0]) {
      args[0] = { ...args[0], host: '127.0.0.1' }
    } else if (typeof args[0] === 'number' || (typeof args[0] === 'string' && /^\d+$/.test(args[0]))) {
      if (typeof args[1] === 'string') args[1] = '127.0.0.1'
      else args.splice(1, 0, '127.0.0.1')
    }
    return original.apply(this, args)
  }
}
`

export async function writeLoopbackPreload(dataDir, routes = {}) {
  const dest = join(dataDir, 'loopback.cjs')
  const egress = Object.keys(routes).length ? '\n;(' + installSiteRoutes.toString() + ')(require("node:net"),' + JSON.stringify(routes) + ');\n' : ''
  await writeFile(dest, loopbackPreload + egress, { mode: 0o600 })
  return dest
}

export function cleanEnv() {
  // No NODE_OPTIONS, BUN_OPTIONS, ACDE_APP_SOCKETS, ACDE_APP_CHANNEL, inherited credentials, or application-specific ports.
  return Object.fromEntries(['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ', 'SSL_CERT_FILE', 'SSL_CERT_DIR']
    .filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]))
}

// Run outside acdev's patched gateway process. Reserve distinct kernel-assigned loopback ports
// simultaneously, then release them just before the private listeners are started.
export async function allocatePorts(names, signal) {
  const script = `const net=require('node:net');const n=Number(process.argv[1]);const sockets=[];
    Promise.all(Array.from({length:n},()=>new Promise((res,rej)=>{
      const s=net.createServer();sockets.push(s);s.once('error',rej);s.listen(0,'127.0.0.1',()=>res(s.address().port))
    }))).then(ports=>{console.log(JSON.stringify(ports));for(const s of sockets)s.close()})
    .catch(e=>{console.error(e.message);process.exit(1)})`
  const { stdout } = await execFileAsync(process.execPath, ['-e', script, String(names.length)], { env: cleanEnv(), signal })
  const ports = JSON.parse(stdout)
  if (new Set(ports).size !== names.length || ports.some(p => !Number.isInteger(p) || p < 1 || p > 65535)) {
    throw new Error('Could not reserve distinct loopback ports for Huly')
  }
  return Object.fromEntries(names.map((n, i) => [n, ports[i]]))
}

export function connect(port, signal) {
  return new Promise((resolve, reject) => {
    const s = createConnection({ host: '127.0.0.1', port, signal })
    s.once('connect', () => { s.destroy(); resolve() })
    s.once('error', reject)
  })
}

// One observation on a slow cold start. Inspect only the managed PID and intended port,
// never its environment, command arguments, URLs, or client request bytes.
async function reportDelayedFront(pid, port, elapsedMs, refused) {
  const stat = await readFile('/proc/'+pid+'/stat','utf8').catch(() => '')
  const tcp = await readFile('/proc/self/net/tcp','utf8').catch(() => '')
  const end = stat.lastIndexOf(')'), fields = stat.slice(end + 2).split(' ')
  const target = '0100007F:'+port.toString(16).padStart(4,'0').toUpperCase()
  const listening = tcp.split('\n').some(row => { const col = row.trim().split(/\s+/); return col[1] === target && col[3] === '0A' })
  console.warn('Huly delayed front start:', JSON.stringify({pid,port,elapsedMs,refused,
    program:end === -1 ? null : stat.slice(stat.indexOf('(')+1,end),state:fields[0] || null,
    cpuTicks:stat ? Number(fields[11])+Number(fields[12]) : null,
    majorFaults:stat ? Number(fields[9]) : null,listening:tcp ? listening : null}))
}

export async function processGroup(dataDir, signal, fail) {
  const logDir = join(dataDir, 'logs')
  await mkdir(logDir, { recursive: true, mode: 0o700 })
  const children = new Map()
  const retiring = new Set()
  let closing = false
  let stopping

  async function launch(name, command, args, { cwd, env = {}, onFailure }) {
    signal.throwIfAborted()
    if (closing || children.has(name)) throw new Error('Cannot start Huly service ' + name)
    const log = await open(join(logDir, name + '.log'), 'a', 0o600)
    let child
    try {
      signal.throwIfAborted()
      // A single crashed window leader also loses its children even if the app cgroup still has a surviving window.
      // SIGINT is PostgreSQL's fast clean shutdown; other services cannot linger behind their JS signal handlers.
      const [cmd, argv] = parentBound(command, args, name === 'postgres' ? 'INT' : 'KILL')
      child = spawn(cmd, argv, { detached: true, cwd, env: { ...cleanEnv(), ...env }, stdio: ['ignore', log.fd, log.fd] })
      const item = { child }
      item.exit = new Promise(resolve => {
        const ended = error => {
          if (item.error) return
          item.error = error
          resolve()
          if (!closing && !signal.aborted && !retiring.has(name)) {
            if (onFailure) {
              if (children.get(name) === item) children.delete(name)
              onFailure(error)
            } else fail(error)
          }
        }
        child.once('error', e => ended(new Error('Cannot start Huly ' + name + ': ' + (e.code || e.message))))
        child.once('exit', (code, sig) => ended(new Error('Huly ' + name + ' stopped (' + (sig ?? 'exit ' + code) + '). See ' + name + '.log in the application data folder.')))
      })
      children.set(name, item)
    } finally { await log.close() }
    return child
  }

  async function waitForPort(name, port, timeoutMs = 120000) {
    const started = Date.now(), end = started + timeoutMs, item = children.get(name)
    let retries = 0
    const timer = name === 'front' && process.platform === 'linux' && setTimeout(async () => {
      if (item) await reportDelayedFront(item.child.pid, port, Date.now()-started, retries)
    }, 8000)
    try {
      for (;;) {
        signal.throwIfAborted()
        if (item?.error) throw item.error
        try { await connect(port, signal); return } catch (err) {
          signal.throwIfAborted()
          if (err.code !== 'ECONNREFUSED') throw err
          retries++
        }
        if (Date.now() >= end) throw new Error('Huly ' + name + ' did not become ready. See ' + name + '.log in the application data folder.')
        await delay(150, undefined, { signal })
      }
    } finally { if (timer) clearTimeout(timer) }
  }

  function send(child, sig) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    try { process.kill(-child.pid, sig) } catch (err) { if (err.code !== 'ESRCH') throw err }
  }
  function stop() {
    if (stopping) return stopping
    closing = true
    stopping = (async () => {
      // Send to process groups, not process names. SIGINT is PostgreSQL's documented fast *clean* shutdown.
      // The acdev runtime allows only 3s before killing its backend; signal every group before awaiting any.
      const groups = [...children].reverse()
      for (const [name, { child }] of groups) send(child, name === 'postgres' ? 'SIGINT' : 'SIGTERM')
      const closed = Promise.all(groups.map(([, group]) => group.exit))
      const done = await Promise.race([closed.then(() => true), delay(1600, false, { ref: false })])
      if (!done) {
        for (const [, { child }] of groups) send(child, 'SIGKILL')
        await closed
      }
    })()
    return stopping
  }
  async function retire(name) {
    const group = children.get(name)
    if (!group) return
    retiring.add(name)
    try {
      send(group.child, 'SIGTERM')
      if (!await Promise.race([group.exit.then(() => true), delay(3000, false, { ref: false })])) send(group.child, 'SIGKILL')
      await group.exit
    } finally { children.delete(name); retiring.delete(name) }
  }
  async function start(name, command, args, options, port, timeoutMs) {
    let exited
    const { onFailure } = options
    try {
      await launch(name, command, args, onFailure ? {...options, onFailure: error => { exited = error; onFailure(error) }} : options)
      if (exited) throw exited
      if (port) await waitForPort(name, port, timeoutMs)
      if (exited) throw exited
    } catch (error) {
      if (onFailure && !signal.aborted && !exited) {
        await retire(name)
        onFailure(error)
      }
      throw error
    }
  }
  return { launch, waitForPort, stop, retire, start }
}
