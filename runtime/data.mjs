// Native database and object storage for the single-user, loopback-only Huly installation.
import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, open, readFile, rename, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parentBound, systemTool } from './parent-bound.mjs'

function once(command, args, { env, input = '', signal, passwordFd }) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const [executable, argv] = parentBound(command, args, 'TERM')
    const stdio = ['pipe', 'pipe', 'pipe']
    if (passwordFd !== undefined) stdio.push(passwordFd)
    const child = spawn(executable, argv, { env, stdio, detached: true })
    let stdout = '', stderr = ''
    const cancel = () => {
      if (!child.pid) return
      // initdb launches postgres itself; stop its entire process group during shutdown.
      try { process.kill(-child.pid, 'SIGTERM') } catch (e) { if (e.code !== 'ESRCH') reject(e) }
    }
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.stdin.on('error', (err) => { if (err.code !== 'EPIPE') reject(err) })
    child.once('error', reject)
    signal.addEventListener('abort', cancel, { once: true })
    child.once('close', (code) => {
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) reject(signal.reason)
      else if (code !== 0) reject(new Error(`${command.split('/').pop()} exited ${code}: ${stderr.trim()}`))
      else resolve(stdout.trim())
    })
    child.stdin.end(input)
  })
}

async function exists(path) {
  try { await access(path); return true }
  catch (error) { if (error.code === 'ENOENT') return false; throw error }
}

export async function startData({ payloadDir, dataDir, ports, credentials, launch, waitForPort, signal }) {
  const data = join(payloadDir, 'data')
  const pg = join(data, 'postgres'), bin = (name) => join(pg, 'bin', name)
  const cluster = join(dataDir, 'postgres'), objects = join(dataDir, 'minio')
  const host = '127.0.0.1'
  // Every PostgreSQL executable/extension carries a relative ELF RUNPATH. Do not let
  // initdb's child /bin/sh load PostgreSQL's bundled readline instead of the host's.
  // Do not inherit the acdev listen shim, unrelated PG* configuration, or another app's credentials.
  const env = { PATH: process.env.PATH, LANG: 'C' }
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  await mkdir(objects, { recursive: true, mode: 0o700 })
  if (!await exists(join(cluster, 'PG_VERSION'))) {
    const fresh = await mkdtemp(join(dataDir, 'initdb-'))
    try {
      const passwordFile = join(fresh, 'password')
      const newCluster = join(fresh, 'cluster')
      // Unlink before writing: even a controller SIGKILL cannot leave a plaintext password in staging.
      const password = await open(passwordFile, 'wx+', 0o600)
      try {
        await unlink(passwordFile)
        await password.writeFile(credentials.postgresPassword + '\n')
        await once(bin('initdb'), ['-D', newCluster, '-L', join(pg, 'share'), '-U', 'huly',
          '--encoding=UTF8', '--locale=C', '--auth=scram-sha-256', '--pwfile=/proc/self/fd/3'], {
          env, signal, passwordFd: password.fd
        })
      } finally { await password.close() }
      await rename(newCluster, cluster)
    } finally { await rm(fresh, { force: true, recursive: true }) }
  }
  const major = (await readFile(join(cluster, 'PG_VERSION'), 'utf8')).trim()
  if (major !== '16') throw new Error(`Huly requires PostgreSQL 16, but this data directory is version ${major}; migrate it before starting.`)
  // Hold the same inode across windows, in postgres itself. A new postmaster waits for the
  // old one's final checkpoint even when its PID is invisible in the new window's namespace.
  await launch('postgres', systemTool('flock'), ['--no-fork', join(dataDir, 'postgres.lock'),
    bin('postgres'), '-D', cluster, '-h', host, '-p', String(ports.postgres),
    '-c', 'unix_socket_directories=', '-c', 'shared_buffers=16MB'], { cwd: cluster })
  await launch('minio', join(data, 'minio', 'minio'), ['server', objects, '--address', host + ':' + ports.minio,
    '--console-address', host + ':' + ports.minioConsole], { cwd: dataDir, env: {
    MINIO_ROOT_USER: credentials.minioAccess, MINIO_ROOT_PASSWORD: credentials.minioSecret,
    MINIO_BROWSER: 'off', MINIO_UPDATE: 'off', GOMAXPROCS: '2', GOMEMLIMIT: '90MiB'
  } })
  await Promise.all([waitForPort('postgres', ports.postgres), waitForPort('minio', ports.minio)])
  const startup = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
  const sqlEnv = { ...env, PGHOST: host, PGPORT: String(ports.postgres), PGUSER: 'huly',
    PGPASSWORD: credentials.postgresPassword, PGCONNECT_TIMEOUT: '3', PGSSLMODE: 'disable' }
  const psql = (db, args, input = '') => once(bin('psql'), ['-X', '--no-password', '-v', 'ON_ERROR_STOP=1',
    '-d', db, ...args], { env: sqlEnv, signal: startup, input })
  // A bound socket is not evidence that startup recovery has finished or that this installation owns the cluster.
  await Promise.all([
    (async () => {
      while (true) {
        try { await psql('postgres', ['-Atc', 'SELECT 1']); break }
        catch (error) {
          if (!/starting up|recovery mode|not yet accepting connections/i.test(error.message)) throw error
        }
        await sleep(150, undefined, { signal: startup })
      }
      if (await psql('postgres', ['-Atc', "SELECT 1 FROM pg_database WHERE datname = 'huly'"]) !== '1') {
        await psql('postgres', ['-c', 'CREATE DATABASE huly'])
      }
      await psql('huly', ['-c', 'CREATE EXTENSION IF NOT EXISTS pgcrypto'])
      await psql('huly', ['-f', join(data, 'communication.sql')])
    })(),
    (async () => {
      while (true) {
        const response = await fetch(`http://${host}:${ports.minio}/minio/health/ready`, { signal: startup })
        if (response.ok) break
        if (response.status !== 503) throw new Error(`MinIO readiness returned HTTP ${response.status}`)
        await sleep(150, undefined, { signal: startup })
      }
    })()
  ])
  const dbUrl = new URL(`postgresql://huly@${host}:${ports.postgres}/huly`)
  dbUrl.password = credentials.postgresPassword
  const auth = new URLSearchParams({ accessKey: credentials.minioAccess, secretKey: credentials.minioSecret })
  const queryStatus = sql => once(bin('psql'), ['-X', '--no-password', '-v', 'ON_ERROR_STOP=1', '-qAt', '-d', 'huly', '-f', '-'], {
    env: { ...sqlEnv, PGOPTIONS: '-c default_transaction_read_only=on' }, input: sql, signal
  })
  return { dbUrl: dbUrl.href, queryStatus, storageConfig: `minio|${host}:${ports.minio}?${auth}` }
}
