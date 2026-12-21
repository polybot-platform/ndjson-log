import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import {
  createBatchDestination,
  createLogger,
  createStdoutDestination,
} from 'ndjson-log'

const [mode, report] = process.argv.slice(2)
const requests = 8000,
  concurrency = 4,
  linesPerRequest = 4
const payload = 'x'.repeat(1024)
let attempted = 0,
  received = 0,
  drops = 0,
  droppedBytes = 0,
  sendFailures = 0,
  writerErrors = 0,
  requestFailures = 0
void process.stdout.isTTY
const sink =
  mode === 'batch'
    ? createBatchDestination({
        maxBatchSize: 64,
        maxQueueSize: 512,
        maxConcurrency: 1,
        async send(lines) {
          await delay(10)
          received += lines.length
        },
        onDrop({ count, bytes }) {
          drops += count
          droppedBytes += bytes
        },
        onError() {
          sendFailures++
        },
      })
    : createStdoutDestination({
        onError(_error, bytes) {
          droppedBytes += bytes
          writerErrors++
        },
      })
const log = createLogger({
  level: mode === 'disabled' ? 'silent' : 'info',
  destinations: [sink],
})
const server = createServer((req, res) => {
  if (req.url === '/run') {
    for (let i = 0; i < linesPerRequest; i++)
      log.info({ id: attempted++, payload }, 'request')
  }
  res.end('ok')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const url = `http://127.0.0.1:${server.address().port}`
async function request(path) {
  const response = await fetch(url + path, {
    signal: AbortSignal.timeout(5000),
  })
  if ((await response.text()) !== 'ok') throw new Error('Bad response')
}
for (let i = 0; i < 20; i++) await request('/warmup')
const latency = [],
  lag = []
const start = performance.now()
let previous = start
function tick() {
  const now = performance.now()
  lag.push(Math.max(0, now - previous - 2))
  previous = now
}
const timer = setInterval(tick, 2)
let next = 0
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (next++ < requests) {
      const before = performance.now()
      try {
        await request('/run')
      } catch {
        requestFailures++
      }
      latency.push(performance.now() - before)
    }
  }),
)
const end = performance.now()
clearInterval(timer)
tick()
const { rss, heapUsed } = process.memoryUsage()
server.close()
server.closeAllConnections?.()
const draining = performance.now()
await log.flushAsync({ timeoutMs: 8000 })
log.close()
const drainMs = performance.now() - draining
function stats(values) {
  values.sort((a, b) => a - b)
  const p = (q) => values[Math.ceil(q * values.length) - 1]
  return {
    n: values.length,
    p50: p(0.5),
    p95: p(0.95),
    p99: p(0.99),
    max: values.at(-1),
  }
}
writeFileSync(
  report,
  JSON.stringify({
    mode,
    requests,
    concurrency,
    linesPerRequest,
    attempted,
    emitted: mode === 'disabled' ? 0 : attempted,
    received,
    drops,
    droppedBytes,
    sendFailures,
    writerErrors,
    requestFailures,
    requestMs: stats(latency),
    eventLoopDelayMs: stats(lag),
    loadMs: end - start,
    drainMs,
    rss,
    heapUsed,
  }),
)
