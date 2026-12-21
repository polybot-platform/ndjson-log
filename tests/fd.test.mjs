import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createFdWriter, createLogger } from '../dist/index.js'

const fd = 12345678

async function simulate(write, test) {
  const original = fs.writeSync
  fs.writeSync = (descriptor, ...args) =>
    descriptor === fd ? write(...args) : original(descriptor, ...args)
  try {
    await test()
  } finally {
    fs.writeSync = original
  }
}

it('resumes short writes inside UTF-8 characters and preserves FIFO during stalls', async () => {
  const output = []
  let count = 0
  await simulate(
    (chunk) => {
      count++
      if (count === 2) throw Object.assign(new Error(), { code: 'EAGAIN' })
      if (count === 3) return 0
      if (count === 4) throw Object.assign(new Error(), { code: 'EINTR' })
      const part = Buffer.from(chunk).subarray(0, 2)
      output.push(part)
      return part.length
    },
    async () => {
      const errors = []
      const writer = createFdWriter({
        fd,
        onError: (...args) => errors.push(args),
      })
      writer.write('a😀b\n')
      writer.write('é\n')
      const oversized = 'x'.repeat(4 * 1024 * 1024)
      writer.write(oversized)
      await Promise.all([writer.flushAsync(), writer.flushAsync()])
      writer.close()
      assert.equal(Buffer.concat(output).toString(), 'a😀b\né\n')
      assert.deepEqual(
        errors.map(([, bytes]) => bytes),
        [oversized.length],
      )
    },
  )
})

it('handles permanent errors on automatic and explicit flush without throwing', async () => {
  const failure = Object.assign(new Error(), { code: 'EPIPE' })
  await simulate(
    () => {
      throw failure
    },
    async () => {
      for (const timer of [true, false]) {
        const errors = []
        const writer = createFdWriter({
          fd,
          sync: false,
          flushIntervalMs: 2,
          onError: (...args) => {
            errors.push(args)
            throw new Error('failed observer')
          },
        })
        writer.write('é\n')
        if (timer) await delay(30)
        else writer.flush()
        assert.deepEqual(errors, [[failure, 3]])
        writer.close()
      }
    },
  )
})

it('drains stdout into a slow pipe without losing records', async () => {
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {createLogger} from '${new URL('../dist/index.js', import.meta.url).href}'
    void process.stdout.isTTY
    const logger=createLogger()
    const msg='😀'.repeat(1024)
    for(let i=0;i<500;i++) logger.info({i},msg)
    await logger.flushAsync()
    logger.close()
  `,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'], timeout: 10000 },
  )
  const exit = new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('exit', resolve)
  })
  await delay(200)
  const chunks = []
  for await (const chunk of child.stdout) chunks.push(chunk)
  assert.equal(await exit, 0)
  const lines = Buffer.concat(chunks).toString().trimEnd().split('\n')
  assert.equal(lines.length, 500)
  const message = '😀'.repeat(1024)
  for (const [i, line] of lines.entries()) {
    const record = JSON.parse(line)
    assert.equal(record.i, i)
    assert.equal(record.msg, message)
  }
})

it('bounds retries on a stuck fd, reports dropped bytes, then accepts fresh writes', async () => {
  const errors = []
  let calls = 0
  let stalled = true
  await simulate(
    (chunk) => {
      calls++
      return stalled ? 0 : Buffer.byteLength(chunk)
    },
    async () => {
      const writer = createFdWriter({
        fd,
        onError: (_err, bytes) => errors.push(bytes),
      })
      writer.write('abc')
      writer.write('é')
      const drain = writer.flushAsync()
      for (let i = 0; i < 20; i++) writer.flush()
      assert.equal(calls, 1)
      await drain
      assert.equal(calls, 11)
      assert.deepEqual(errors, [5])
      stalled = false
      writer.write('ok')
      assert.equal(calls, 12)
      writer.close()
    },
  )
})

it('close cancels retries, reports an undrained tail and settles a waiting flush', async () => {
  const errors = []
  await simulate(
    () => 0,
    async () => {
      const writer = createFdWriter({
        fd,
        onError: (_err, bytes) => errors.push(bytes),
      })
      writer.write('abc')
      const drain = writer.flushAsync()
      writer.close()
      await drain
      assert.deepEqual(errors, [3])
    },
  )
})

it('isolates throwing custom writers and rejected drains from healthy destinations', async () => {
  const calls = []
  const errors = []
  function fail() {
    throw new Error('offline')
  }
  const logger = createLogger({
    destinations: [
      {
        kind: 'json',
        writer: {
          write: fail,
          flush: fail,
          flushAsync: async () => fail(),
          close: fail,
        },
        onWriterError(error) {
          errors.push(error.message)
          throw new Error('observer failed')
        },
      },
      {
        kind: 'json',
        writer: {
          write(line) {
            calls.push(JSON.parse(line).msg)
          },
          flush() {
            calls.push('flush')
          },
          close() {
            calls.push('close')
          },
        },
      },
    ],
  })
  logger.info('hello')
  logger.flush()
  await logger.flushAsync()
  logger.close()
  assert.deepEqual(calls, ['hello', 'flush', 'flush', 'close'])
  assert.deepEqual(errors, Array(4).fill('offline'))
})

it('does not consume backoff retries when flush is called repeatedly after a short write', async () => {
  let stalled = true,
    calls = 0
  const errors = [],
    output = []
  await simulate(
    (chunk) => {
      calls++
      if (calls === 1) {
        output.push(Buffer.from(chunk).subarray(0, 1))
        return 1
      }
      if (stalled) return 0
      output.push(Buffer.from(chunk))
      return Buffer.byteLength(chunk)
    },
    async () => {
      const writer = createFdWriter({ fd, onError: (err) => errors.push(err) })
      writer.write('é\n')
      for (let i = 0; i < 30; i++) writer.flush()
      writer.write('ok\n')
      stalled = false
      await writer.flushAsync()
      writer.close()
      assert.equal(calls, 4)
      assert.deepEqual(errors, [])
      assert.equal(Buffer.concat(output).toString(), 'é\nok\n')
    },
  )
})

it('counts pending UTF-8 bytes and allows disabling or limiting retries', async () => {
  for (const maxRetries of [0, 2]) {
    const drops = []
    let calls = 0
    await simulate(
      () => {
        calls++
        return 0
      },
      async () => {
        const writer = createFdWriter({
          fd,
          maxRetries,
          maxPendingBytes: 5,
          onError: (_, bytes) => drops.push(bytes),
        })
        writer.write('😀')
        writer.write('a')
        writer.write('é')
        await writer.flushAsync()
        assert.deepEqual(drops, maxRetries ? [2, 5] : [4, 1, 2])
        assert.equal(calls, 3)
        writer.close()
      },
    )
  }
})

it('shares one beforeExit listener and releases idle buffered writers', async () => {
  const before = process.listenerCount('beforeExit')
  let writes = 0
  await simulate(
    (chunk) => {
      writes++
      return Buffer.byteLength(chunk)
    },
    () => {
      const writers = Array.from({ length: 20 }, () =>
        createFdWriter({ fd, sync: false }),
      )
      for (const writer of writers) writer.write('line\n')
      assert.equal(process.listenerCount('beforeExit'), before + 1)
      for (const writer of writers) writer.flush()
      assert.equal(process.listenerCount('beforeExit'), before)
      for (const writer of writers) writer.write('again\n')
      for (const writer of writers) writer.close()
      assert.equal(writes, 40)
      assert.equal(process.listenerCount('beforeExit'), before)
    },
  )
})
