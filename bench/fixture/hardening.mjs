import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  createBatchDestination,
  createLogger,
  createPrettyDestination,
} from 'ndjson-log'

const iterations = 50000
function measure(name, fn) {
  const samples = []
  for (let round = 0; round < 7; round++) {
    const start = performance.now()
    for (let i = 0; i < iterations; i++) fn()
    if (round >= 2) samples.push(performance.now() - start)
  }
  const medianMs = samples.toSorted((a, b) => a - b)[2]
  console.log(JSON.stringify({ name, iterations, medianMs, samples }))
}

const flat = {
  method: 'POST',
  pathname: '/api/chat',
  status: 200,
  durationMs: 42,
  tenantId: 'demo',
}
const nested = {
  req: { headers: { authorization: 'example' }, method: 'POST' },
  tenantId: 'test',
}
const failure = { reason: new Error('synthetic') }
const context = new AsyncLocalStorage()
const mixinOnly = process.argv.includes('--mixin-only')
const base = { env: 'production', pid: process.pid }
const mixin = () => context.getStore()
if (mixinOnly) context.enterWith({ requestId: 'test-request' })
const cases = [
  ['flat', flat, {}],
  ['mixin', flat, { mixin: () => ({ id: 1 }) }],
]
if (!mixinOnly)
  cases.push(
    ['optional', { ...flat, userId: undefined, requestId: undefined }, {}],
    ['nested', nested, {}],
    ['redaction', nested, { redact: ['req.headers.authorization'] }],
    ['serializer', flat, { serializers: { method: String } }],
    ['pretty', flat, {}],
    ['errors', failure, {}],
  )
else
  cases.push(
    ['empty', flat, { mixin: () => undefined }],
    ['request', flat, { base, mixin }],
    ['message', 'request', { base, mixin }],
    ['collision', flat, { mixin: () => ({ tenantId: 'old' }) }],
    ['redacted', flat, { base, mixin, redact: ['requestId'] }],
  )
for (const [name, fields, options] of cases) {
  if (process.argv.includes('--queue-only')) break
  let last,
    received = 0
  const writer = {
    write(chunk) {
      last = chunk
      received++
    },
    flush() {},
    close() {},
  }
  const dest =
    name === 'pretty'
      ? createPrettyDestination({ writer, colorize: false })
      : { kind: 'json', writer }
  const log = createLogger({ ...options, destinations: [dest] })
  measure(
    name,
    typeof fields === 'string'
      ? () => log.info(fields)
      : () => log.info(fields, 'request'),
  )
  log.close()
  assert.equal(received, iterations * 7)
  if (mixinOnly) {
    const record = JSON.parse(last)
    assert.equal(record.msg, 'request')
    if (name === 'mixin') assert.equal(record.id, 1)
    if (name === 'request' || name === 'message')
      assert.equal(record.requestId, 'test-request')
    if (name === 'redacted') assert.equal(record.requestId, '[REDACTED]')
    if (name === 'collision') assert.equal(record.tenantId, 'demo')
  }
  if (name === 'redaction') assert.doesNotMatch(last, /example/)
  if (name === 'errors' && !process.argv.includes('--legacy'))
    assert.equal(JSON.parse(last).reason.message, 'synthetic')
}
if (!mixinOnly && !process.argv.includes('--serialization-only')) {
  for (const [label, char] of [
    ['ascii', 'x'],
    ['unicode', '漢'],
  ]) {
    const payload = char.repeat(128)
    let delivered = 0
    const dest = createBatchDestination({
      maxBatchSize: 64,
      send(lines) {
        delivered += lines.length
      },
    })
    const logger = createLogger({ destinations: [dest] })
    const fields = { ...flat, payload }
    measure(`batch-${label}`, () => logger.info(fields, 'request'))
    await logger.flushAsync()
    assert.equal(delivered, iterations * 7)
    logger.close()
    for (const maxQueueSize of [512, 10000]) {
      let release
      const blocked = new Promise((resolve) => {
        release = resolve
      })
      let dropped = 0,
        received = 0
      const { writer } = createBatchDestination({
        maxQueueSize,
        maxBatchSize: 64,
        send: (lines) => {
          received += lines.length
          return blocked
        },
        onDrop: ({ count }) => {
          dropped += count
        },
      })
      const line = `${payload}\n`
      const write = () => writer.write(line)
      for (let i = 0; i < maxQueueSize + 64; i++) write()
      measure(`queue-${label}-${maxQueueSize}`, write)
      release()
      await writer.flushAsync()
      assert.equal(dropped, iterations * 7)
      assert.equal(received, maxQueueSize + 64)
      writer.close()
    }
  }
}
