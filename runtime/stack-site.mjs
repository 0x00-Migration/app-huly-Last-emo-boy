import { createConnection } from 'node:net'

// Kafka ApiVersions v0 is a read-only protocol-level handshake (no topic creation or writes).
// A TCP connect alone would also succeed against an HTTP server bound to the wrong port.
export function checkBroker(address, signal) {
  const colon = address.lastIndexOf(':')
  const host = address.slice(0, colon).replace(/^\[(.*)\]$/, '$1')
  const port = Number(address.slice(colon + 1))
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port, signal })
    const packet = Buffer.alloc(14)
    packet.writeInt32BE(10, 0)
    packet.writeInt16BE(18, 4)
    packet.writeInt32BE(1, 8)
    let head = Buffer.alloc(0)
    const finish = error => { socket.destroy(); if (error) reject(error); else resolve() }
    socket.once('connect', () => socket.write(packet))
    socket.once('error', finish)
    socket.once('end', () => finish(new Error('broker closed before ApiVersions')))
    socket.on('data', data => {
      head = Buffer.concat([head, data.subarray(0, 10)])
      if (head.length < 10) return
      if (head.readInt32BE(0) < 6 || head.readInt32BE(4) !== 1 || head.readInt16BE(8) !== 0) {
        finish(new Error('unexpected Kafka ApiVersions response'))
      } else finish()
    })
  })
}

export async function checkSite({ redpandaBrokers, elasticsearchUrl }, signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(6000)])
  const kafka = Promise.any(redpandaBrokers.split(',').map(b => checkBroker(b, deadline)))
    .catch(() => { signal.throwIfAborted(); throw new Error('Redpanda is unavailable at ' + redpandaBrokers + '. Check the site.json broker addresses.') })
  const elastic = (async () => {
    try {
      const r = await fetch(elasticsearchUrl + '/_cluster/health', { signal: deadline })
      if (!r.ok) throw new Error('HTTP ' + r.status)
      const { status } = await r.json()
      if (!['yellow', 'green'].includes(status)) throw new Error('cluster status ' + status)
    } catch (error) {
      signal.throwIfAborted()
      throw new Error('Elasticsearch is not ready at ' + elasticsearchUrl + ': ' + error.message)
    }
  })()
  await Promise.all([kafka, elastic])
}
