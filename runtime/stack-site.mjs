import { createConnection } from 'node:net'
import http from 'node:http'
import https from 'node:https'
import { authority } from './site-network.mjs'

// Kafka Metadata v1 with an empty topics array asks only for brokers, never creates a topic.
// Validate advertised endpoints when using the site proxy: KafkaJS reconnects to those names.
export function checkBroker(address, signal, network, configured) {
  const u = new URL('tcp://' + address)
  const host = u.hostname.replace(/^\[|\]$/g, ''), port = Number(u.port)
  const dest = authority(host, port), path = network?.routes[dest]
  return new Promise((resolve, reject) => {
    const socket = createConnection(path ? { path, signal } : { host, port, signal })
    const packet = Buffer.alloc(18)
    packet.writeInt32BE(14, 0); packet.writeInt16BE(3, 4); packet.writeInt16BE(1, 6); packet.writeInt32BE(1, 8)
    let frame = Buffer.alloc(0)
    const finish = error => { socket.destroy(); if (error) reject(error); else resolve() }
    socket.once('connect', () => socket.write(packet))
    socket.once('error', finish)
    socket.once('end', () => finish(Error(network?.failures.get(dest) || 'Kafka broker closed before Metadata')))
    socket.on('data', chunk => {
      frame = Buffer.concat([frame, chunk])
      try {
        if (frame.length < 4) return
        const length = frame.readInt32BE(0)
        if (length < 12 || length > 1024 * 1024) throw Error('Unexpected Kafka Metadata response size')
        if (frame.length < 4 + length) return
        const count = frame.readInt32BE(8)
        if (frame.readInt32BE(4) !== 1 || count < 1 || count > Math.floor(length/12)) throw Error('Invalid Kafka Metadata response')
        let i = 12
        for (let j = 0; j < count; j++) {
          i += 4 // broker id
          const len = frame.readInt16BE(i); i += 2
          if (len < 1) throw Error('Kafka returned an empty advertised host')
          const h = frame.toString('utf8', i, i + len); i += len
          const p = frame.readInt32BE(i); i += 4
          const rack = frame.readInt16BE(i); i += 2 + Math.max(0,rack)
          const advertised = authority(h, p)
          if (path && !configured.has(advertised)) {
            throw Error('Kafka advertises ' + advertised + '; list all advertised LAN brokers in site.json redpandaBrokers')
          }
        }
        finish()
      } catch (error) { finish(error) }
    })
  })
}

function clusterHealth(url, path, signal) {
  return new Promise((resolve, reject) => {
    // Preserve Host and TLS verification against the original site name, also on private socket routes.
    const request = (url.protocol === 'https:' ? https : http).get(url, {
      ...(path ? { socketPath: path } : {}), agent: false, signal
    }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(Error('HTTP ' + response.statusCode)); return }
      let body = ''
      response.on('error', reject)
      response.setEncoding('utf8')
      response.on('data', txt => { body += txt; if (body.length > 64*1024) request.destroy(Error('oversized Elasticsearch health response')) })
      response.on('end', () => { try { resolve(JSON.parse(body).status) } catch (error) { reject(error) } })
    })
    request.once('error', reject)
  })
}

export async function checkSite({ redpandaBrokers, elasticsearchUrl }, signal, network) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)])
  const brokers = redpandaBrokers.split(',')
  const configured = new Set(brokers.map(b => { const u = new URL('tcp://' + b); return authority(u.hostname, u.port) }))
  const kafka = Promise.any(brokers.map(b => checkBroker(b, deadline, network, configured)))
    .catch(error => {
      signal.throwIfAborted()
      throw Error('Redpanda is unavailable at ' + redpandaBrokers + ': ' + error.errors.map(e=>e.message).join('; '))
    })
  const elastic = (async () => {
    const url = new URL(elasticsearchUrl + '/_cluster/health')
    const dest = authority(url.hostname, url.port || (url.protocol === 'https:' ? 443 : 80))
    try {
      const status = await clusterHealth(url, network?.routes[dest], deadline)
      if (!['yellow', 'green'].includes(status)) throw Error('cluster status ' + status)
    } catch (error) {
      signal.throwIfAborted()
      throw Error('Elasticsearch is not ready at ' + elasticsearchUrl + ': ' + (network?.failures.get(dest) || error.message))
    }
  })()
  await Promise.all([kafka, elastic])
}
