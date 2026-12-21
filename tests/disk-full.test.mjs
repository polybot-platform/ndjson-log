import assert from 'node:assert/strict'
import fs from 'node:fs'
import { it } from 'node:test'
import { createFdWriter } from '../dist/index.js'

const fd = 12345679

/** A disk with limited free bytes and a clock controlled by the test. */
async function simulate(test, code = 'ENOSPC') {
  const originalWrite = fs.writeSync
  const originalNow = performance.now
  const disk = { free: Number.POSITIVE_INFINITY, text: '', calls: 0 }
  let now = originalNow.call(performance)
  fs.writeSync = (descriptor, chunk, ...args) => {
    if (descriptor !== fd) return originalWrite(descriptor, chunk, ...args)
    disk.calls++
    const data = Buffer.from(chunk)
    const length = Math.min(data.length, disk.free)
    if (length === 0) throw Object.assign(new Error('full'), { code })
    disk.free -= length
    disk.text += data.toString('latin1', 0, length)
    return length
  }
  performance.now = () => now
  try {
    await test(disk, (ms) => {
      now += ms
    })
  } finally {
    fs.writeSync = originalWrite
    performance.now = originalNow
  }
}

function open(options) {
  const drops = []
  const writer = createFdWriter({
    fd,
    onError: (error, bytes) => drops.push([error.code, bytes]),
    ...options,
  })
  return { writer, drops }
}

for (const code of ['ENOSPC', 'EDQUOT']) {
  it(`drops and reports records while full, then resumes (${code})`, async () => {
    await simulate((disk, advance) => {
      const { writer, drops } = open()
      writer.write('before\n')
      disk.free = 0
      writer.write('lost\n')
      assert.equal(disk.calls, 2)

      // No system calls until the retry delay has passed.
      advance(999)
      writer.write('paused\n')
      assert.equal(disk.calls, 2)

      // A failed attempt starts another delay.
      advance(1)
      writer.write('still full\n')
      disk.free = Number.POSITIVE_INFINITY
      advance(999)
      writer.write('paused\n')
      assert.equal(disk.calls, 3)

      advance(1)
      writer.write('after\n')
      writer.write('next\n')
      writer.close()
      assert.equal(disk.text, 'before\nafter\nnext\n')
      assert.deepEqual(
        drops,
        [5, 7, 11, 7].map((bytes) => [code, bytes]),
      )
    }, code)
  })
}

it('starts a new line after a record was cut off, without blank lines', async () => {
  await simulate((disk, advance) => {
    const { writer, drops } = open()
    disk.free = 4
    writer.write('{"a":1}\n')
    advance(1000)

    // Still full: the separator itself must not count as dropped.
    writer.write('{"b":2}\n')
    advance(1000)

    // Room for the separator only.
    disk.free = 1
    writer.write('{"c":3}\n')
    advance(1000)

    disk.free = Number.POSITIVE_INFINITY
    writer.write('{"d":4}\n')
    writer.write('{"e":5}\n')
    assert.equal(disk.text, '{"a"\n{"d":4}\n{"e":5}\n')
    assert.deepEqual(
      drops.map(([, bytes]) => bytes),
      [4, 8, 8],
    )
  })
})

it('recovers buffered writers and adds no separator between whole records', async () => {
  await simulate(async (disk, advance) => {
    const { writer, drops } = open({ sync: false })
    disk.free = 4
    writer.write('one\n')
    writer.write('two\n')
    await writer.flushAsync()
    writer.write('paused\n')
    advance(1000)
    disk.free = Number.POSITIVE_INFINITY
    writer.write('three\n')
    await writer.flushAsync()
    writer.write('four\n')
    writer.close()
    assert.equal(disk.text, 'one\nthree\nfour\n')
    assert.deepEqual(
      drops.map(([, bytes]) => bytes),
      [4, 7],
    )
  })
})

it('warns once per outage without an error handler', async () => {
  const warnings = []
  const original = process.emitWarning
  process.emitWarning = (message) => warnings.push(message)
  try {
    await simulate((disk, advance) => {
      const writer = createFdWriter({ fd })
      for (let outage = 0; outage < 2; outage++) {
        disk.free = 0
        writer.write('lost\n')
        writer.write('lost\n')
        advance(1000)
        disk.free = Number.POSITIVE_INFINITY
        writer.write('kept\n')
      }
    })
  } finally {
    process.emitWarning = original
  }
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /dropped 5 bytes and will retry/)
})

it('still disables the writer after any other permanent failure', async () => {
  await simulate((disk, advance) => {
    const { writer, drops } = open()
    disk.free = 0
    writer.write('lost\n')
    disk.free = Number.POSITIVE_INFINITY
    advance(60_000)
    writer.write('ignored\n')
    assert.equal(disk.text, '')
    assert.deepEqual(drops, [['EIO', 5]])
  }, 'EIO')
})
