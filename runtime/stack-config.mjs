import { randomBytes, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const serviceNames = ['stats', 'rekoni', 'kvs', 'pulse', 'account', 'transactor', 'fulltext', 'collaborator', 'workspace', 'front']
export const portNames = ['postgres', 'minio', 'minioConsole', ...serviceNames.filter(s => s !== 'workspace')]
export const localUrl = port => 'http://127.0.0.1:' + port

export async function installation(dataDir) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const name = join(dataDir, 'installation.json')
  async function load() {
    const secrets = JSON.parse(await readFile(name, 'utf8'))
    for (const key of ['installationId', 'appSecret', 'postgresPassword', 'minioAccess', 'minioSecret']) {
      if (!secrets[key] || typeof secrets[key] !== 'string') throw new Error('Invalid Huly installation state: missing ' + key)
    }
    return secrets
  }
  try { return await load() } catch (err) { if (err.code !== 'ENOENT') throw err }
  // Each installation keeps the same signing key, DB credentials, Kafka topics and ES index after reopening.
  const token = () => randomBytes(32).toString('hex')
  const state = { installationId: randomUUID(), appSecret: token(), postgresPassword: token(), minioAccess: 'huly-app', minioSecret: token() }
  const temp = name + '.' + randomUUID()
  await writeFile(temp, JSON.stringify(state) + '\n', { mode: 0o600, flag: 'wx' })
  try { await link(temp, name) } catch (err) { if (err.code !== 'EEXIST') throw err } finally { await rm(temp) }
  return load()
}

export async function readSite(dataDir, options = {}, env = process.env) {
  let stored = {}
  try { stored = JSON.parse(await readFile(join(dataDir, 'site.json'), 'utf8')) } catch (err) {
    if (err.code !== 'ENOENT') throw new Error('Cannot read Huly site.json: ' + (err.code ?? 'invalid JSON'))
  }
  const redpandaBrokers = options.redpandaBrokers ?? env.HULY_REDPANDA_BROKERS ?? stored.redpandaBrokers ?? '127.0.0.1:9092'
  const elasticsearchUrl = options.elasticsearchUrl ?? env.HULY_ELASTICSEARCH_URL ?? stored.elasticsearchUrl ?? 'http://127.0.0.1:9200'
  if (typeof redpandaBrokers !== 'string' || !redpandaBrokers.split(',').every(b => {
    const m = /^(\[[^\]]+\]|[A-Za-z0-9.-]+):(\d+)$/.exec(b)
    return m && Number(m[2]) > 0 && Number(m[2]) <= 65535
  })) throw new Error('site.json: redpandaBrokers must be a comma-separated list of host:port addresses')
  let url
  try { url = new URL(elasticsearchUrl) } catch { throw new Error('site.json: invalid elasticsearchUrl') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('site.json: elasticsearchUrl must be an HTTP(S) endpoint without embedded credentials')
  }
  return { redpandaBrokers, elasticsearchUrl: url.href.replace(/\/$/, '') }
}

export function serviceEnvs({ ports, dbUrl, storageConfig, credentials, site, publicOrigin }) {
  const external = new URL(publicOrigin).origin
  const ws = external.replace(/^http/, 'ws')
  const services = Object.fromEntries(serviceNames.filter(n => n !== 'workspace').map(n => [n, localUrl(ports[n])]))
  const scope = credentials.installationId
  const secret = credentials.appSecret
  const accountInternal = services.account
  const transactorPair = services.transactor.replace(/^http/, 'ws') + ';' + ws + '/_transactor'
  const queue = site.redpandaBrokers + ';.huly-' + scope
  // The desktop does not collect periodic server-fleet telemetry; the user-facing stats API is still available.
  const commonStore = { STORAGE_CONFIG: storageConfig }
  const core = { ...commonStore, SERVER_SECRET: secret, DB_URL: dbUrl, QUEUE_CONFIG: queue, ACCOUNTS_URL: accountInternal }
  return {
    services,
    envs: {
      stats: { PORT: String(ports.stats), SERVER_SECRET: secret },
      rekoni: { PORT: String(ports.rekoni), SECRET: secret },
      kvs: { HULY_BIND_HOST: '127.0.0.1', HULY_BIND_PORT: String(ports.kvs), HULY_DB_CONNECTION: dbUrl, HULY_TOKEN_SECRET: secret },
      pulse: { HULY_BIND_HOST: '127.0.0.1', HULY_BIND_PORT: String(ports.pulse), HULY_TOKEN_SECRET: secret, HULY_BACKEND: 'memory', HULY_HEARTBEAT_TIMEOUT: '60' },
      account: { ...core, ACCOUNT_PORT: String(ports.account), TRANSACTOR_URL: transactorPair, FRONT_URL: external, MODEL_ENABLED: '*' },
      transactor: { ...core, SERVER_PORT: String(ports.transactor), FRONT_URL: external, FULLTEXT_URL: services.fulltext, PULSE_URL: services.pulse, LAST_NAME_FIRST: 'true' },
      collaborator: { ...commonStore, SECRET: secret, COLLABORATOR_PORT: String(ports.collaborator), ACCOUNTS_URL: accountInternal },
      fulltext: { ...core, PORT: String(ports.fulltext), FULLTEXT_DB_URL: site.elasticsearchUrl, ELASTIC_INDEX_NAME: 'huly_' + scope, REKONI_URL: services.rekoni },
      workspace: { ...core, ACCOUNTS_DB_URL: dbUrl, TRANSACTOR_URL: transactorPair, FULLTEXT_URL: services.fulltext, MODEL_ENABLED: '*' },
      front: { ...commonStore, SERVER_PORT: String(ports.front), SERVER_SECRET: secret, ACCOUNTS_URL: external + '/_accounts',
        ACCOUNTS_URL_INTERNAL: accountInternal, STATS_API: external + '/_stats', UPLOAD_URL: '/files', BRANDING_URL: external + '/branding.json',
        COLLABORATOR_URL: ws + '/_collaborator', PULSE_URL: external + '/_pulse', REKONI_URL: external + '/_rekoni',
        GMAIL_URL: '', CALENDAR_URL: '', TELEGRAM_URL: '', DISABLED_FEATURES: 'auto-translate,mailboxes',
        ELASTIC_URL: site.elasticsearchUrl, TITLE: 'Huly', DEFAULT_LANGUAGE: 'en', LAST_NAME_FIRST: 'true' }
    }
  }
}
