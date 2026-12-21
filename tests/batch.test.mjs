import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createBatchDestination } from '../dist/index.js'

it('bounds stalled sends, drops the oldest waiting lines and drains after rejection', async () => {
  let release
  const blocked = new Promise((resolve) => {
    release = resolve
  })
  const batches = []
  const errors = []
  let drops = 0
  const { writer } = createBatchDestination({
    maxBatchSize: 2,
    maxQueueSize: 4,
    maxConcurrency: 2,
    async send(batch) {
      batches.push(batch)
      await blocked
      if (batch[0] === '0') throw new Error('offline')
    },
    onError: (err, batch) => errors.push([err.message, batch]),
    onDrop: ({ count }) => {
      drops += count
    },
  })
  for (let i = 0; i < 1000; i++) writer.write(`${i}\n`)
  assert.equal(drops, 992)
  assert.deepEqual(batches, [
    ['0', '1'],
    ['2', '3'],
  ])
  const pending = writer.flushAsync()
  writer.close()
  writer.write('closed')
  assert.equal(batches.length, 2)
  release()
  await pending
  assert.deepEqual(errors, [['offline', ['0', '1']]])
  assert.deepEqual(batches.slice(2), [
    ['996', '997'],
    ['998', '999'],
  ])
})

it('counts UTF-8 payload bytes and rejects oversized lines without evicting waiting lines', async () => {
  const drops = []
  const batches = []
  const { writer } = createBatchDestination({
    maxQueueBytes: 5,
    send: (batch) => {
      batches.push(batch)
    },
    onDrop: (event) => drops.push(event),
  })
  for (const line of ['é', 'ab', '🍁', 'z', 'abcdef']) writer.write(`${line}\n`)
  await writer.flushAsync()
  assert.deepEqual(drops, [
    { reason: 'overflow', count: 2, bytes: 4 },
    { reason: 'oversized', count: 1, bytes: 6 },
  ])
  assert.deepEqual(batches, [['🍁', 'z']])
})

it('serializes sends by default and flushes a pending partial batch when capacity returns', async () => {
  let release
  const blocked = new Promise((resolve) => {
    release = resolve
  })
  const batches = []
  const { writer } = createBatchDestination({
    maxBatchSize: 2,
    send: (batch) => {
      batches.push(batch)
      return blocked
    },
  })
  for (const line of ['a', 'b', 'c']) writer.write(line)
  writer.close()
  assert.deepEqual(batches, [['a', 'b']])
  release()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(batches, [['a', 'b'], ['c']])
  await writer.flushAsync()
})

it('recovers from synchronous failures and frees capacity immediately for synchronous senders', async () => {
  const batches = []
  const { writer } = createBatchDestination({
    maxBatchSize: 1,
    maxQueueSize: 1,
    send(batch) {
      if (batch[0] === 'bad') throw new Error('offline')
      batches.push(batch)
    },
    onError() {
      throw new Error('handler failed')
    },
  })
  for (const line of ['bad', 'ok', 'again']) writer.write(line)
  assert.deepEqual(batches, [['ok'], ['again']])
  await writer.flushAsync()
})

it('rejects invalid batch destination limits', () => {
  for (const key of [
    'maxQueueSize',
    'maxBatchSize',
    'maxQueueBytes',
    'maxConcurrency',
    'flushIntervalMs',
  ]) {
    for (const value of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      assert.throws(
        () => createBatchDestination({ send() {}, [key]: value }),
        new RegExp(key),
      )
    }
  }
  assert.throws(
    () => createBatchDestination({ send() {}, flushIntervalMs: 2 ** 31 }),
    /flushIntervalMs/,
  )
})

it('isolates failing drop observers on overflow and oversized records', async () => {
  const seen = [],
    sent = []
  const { writer } = createBatchDestination({
    maxQueueSize: 1,
    maxQueueBytes: 3,
    send(lines) {
      sent.push(...lines)
    },
    onDrop({ reason }) {
      seen.push(reason)
      throw Error('observer')
    },
  })
  writer.write('a')
  writer.write('b')
  writer.write('xxxx')
  await writer.flushAsync()
  assert.deepEqual(seen, ['overflow', 'oversized'])
  assert.deepEqual(sent, ['b'])
})

it('preserves FIFO across growth, wraparound, byte evictions and a partial final batch', async () => {
  const expected = [],
    sent = [],
    drops = []
  let bytes = 0,
    dropped = 0
  const { writer } = createBatchDestination({
    maxBatchSize: 200,
    maxQueueSize: 97,
    maxQueueBytes: 400,
    flushIntervalMs: 60000,
    send: (lines) => {
      sent.push(...lines)
    },
    onDrop: (event) => drops.push(event),
  })
  for (let cycle = 0; cycle < 3; cycle++) {
    for (let i = 0; i < 1200; i++) {
      const line = i % 11 === 0 ? `🧪${i}` : String(i)
      while (expected.length === 97 || bytes + Buffer.byteLength(line) > 400) {
        const old = expected.shift()
        bytes -= Buffer.byteLength(old)
        dropped += Buffer.byteLength(old)
      }
      expected.push(line)
      bytes += Buffer.byteLength(line)
      writer.write(line)
    }
    await writer.flushAsync()
    assert.deepEqual(sent.splice(0), expected.splice(0))
    bytes = 0
  }
  assert.equal(
    drops.reduce((n, d) => n + d.bytes, 0),
    dropped,
  )
  writer.close()
})

it('keeps byte counts through wrapped growth and a stalled flush below batch size', async () => {
  let release
  const blocked = new Promise((resolve) => {
    release = resolve
  })
  const sent = []
  const drops = []
  const { writer } = createBatchDestination({
    maxBatchSize: 5,
    maxQueueSize: 19,
    maxQueueBytes: 40,
    flushIntervalMs: 60000,
    send(lines) {
      sent.push(lines)
      if (sent.length === 1) return blocked
    },
    onDrop: (event) => drops.push(event),
  })
  for (let i = 0; i < 5; i++) writer.write('start')
  for (let i = 0; i < 18; i++) writer.write(i % 2 ? '漢' : 'x')
  writer.write('é'.repeat(19))
  assert.deepEqual(drops, [{ reason: 'overflow', count: 18, bytes: 36 }])
  release()
  await blocked
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(sent, [Array(5).fill('start'), ['é'.repeat(19)]])
  await writer.flushAsync()
  writer.close()
})
