import { installSiteRoutes } from './site-network.mjs'
import { spawn, execFile } from 'node:child_process'
import { open, mkdir, writeFile } from 'node:fs/promises'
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

export async function processGroup(dataDir, signal, fail) {
  const logDir = join(dataDir, 'logs')
  await mkdir(logDir, { recursive: true, mode: 0o700 })
  const children = new Map()
  const retiring = new Set()
  let closing = false
  let stopping

  async function launch(name, command, args, { cwd, env = {} }) {
    signal.throwIfAborted()
    if (closing || children.has(name)) throw new Error('Cannot start Huly service ' + name)
    const log = await open(join(logDir, name + '.log'), 'a', 0o600)
    let child
    try {
      signal.throwIfAborted()
      // A single crashed window leader also loses its children even if the app cgroup still has a surviving window.
      // SIGINT is PostgreSQL's fast clean shutdown; other services cannot linger behind their JS signal handlers.
      const cmd = process.platform === 'linux' ? '/usr/bin/setpriv' : command
      const argv = process.platform === 'linux' ? ['--pdeathsig', name === 'postgres' ? 'INT' : 'KILL', '--', command, ...args] : args
      child = spawn(cmd, argv, { detached: true, cwd, env: { ...cleanEnv(), ...env }, stdio: ['ignore', log.fd, log.fd] })
      const exit = new Promise(resolve => {
        const ended = error => {
          resolve()
          if (!closing && !signal.aborted && !retiring.has(name)) fail(error)
        }
        child.once('error', e => ended(new Error('Cannot start Huly ' + name + ': ' + (e.code || e.message))))
        child.once('exit', (code, sig) => ended(new Error('Huly ' + name + ' stopped (' + (sig ?? 'exit ' + code) + '). See ' + name + '.log in the application data folder.')))
      })
      children.set(name, { child, exit })
    } finally { await log.close() }
    return child
  }

  async function waitForPort(name, port, timeoutMs = 120000) {
    const end = Date.now() + timeoutMs
    for (;;) {
      signal.throwIfAborted()
      try { await connect(port, signal); return } catch (err) {
        signal.throwIfAborted()
        if (err.code !== 'ECONNREFUSED') throw err
      }
      if (Date.now() >= end) throw new Error('Huly ' + name + ' did not become ready. See ' + name + '.log in the application data folder.')
      await delay(150, undefined, { signal })
    }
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
  return { launch, waitForPort, stop, retire }
}
