import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import {
  createBatchDestination,
  createFdWriter,
  createFileDestination,
  createLogger,
  createPrettyDestination,
  createStdoutDestination,
} from '../dist/index.js'

it('rejects invalid levels and preserves an active logger after a failed change', () => {
  const logger = createLogger({ level: 'warn' })
  for (const level of ['WARN', 'constructor', '__proto__', '', null, 10, {}]) {
    assert.throws(() => createLogger({ level }), /level/)
    assert.throws(() => {
      logger.level = level
    }, /level/)
    assert.equal(logger.level, 'warn')
    assert.equal(logger.isLevelEnabled('info'), false)
    assert.throws(
      () =>
        createLogger({
          destinations: [{ kind: 'json', minLevel: level, writer: {} }],
        }),
      /minLevel/,
    )
    assert.throws(
      () => createStdoutDestination({ minLevel: level }),
      /minLevel/,
    )
    assert.throws(
      () => createPrettyDestination({ minLevel: level }),
      /minLevel/,
    )
    assert.throws(
      () => createBatchDestination({ send() {}, minLevel: level }),
      /minLevel/,
    )
  }
  logger.level = 'silent'
  logger.close()
})

it('validates limits before opening files or installing exit listeners', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nd-options-'))
  const path = join(dir, 'keep.log')
  const before = process.listenerCount('beforeExit')
  try {
    writeFileSync(path, 'keep')
    for (const invalid of [-1, 0, 1.5, NaN, Infinity, 2 ** 53, null, '123']) {
      assert.throws(
        () => createLogger({ maxPendingBytes: invalid }),
        /maxPendingBytes/,
      )
      assert.throws(
        () => createStdoutDestination({ maxPendingBytes: invalid }),
        /maxPendingBytes/,
      )
      assert.throws(
        () =>
          createFileDestination({
            path,
            append: false,
            maxPendingBytes: invalid,
          }),
        /maxPendingBytes/,
      )
      if (invalid !== 0) {
        assert.throws(() => createLogger({ maxRetries: invalid }), /maxRetries/)
        assert.throws(
          () => createPrettyDestination({ maxRetries: invalid }),
          /maxRetries/,
        )
        assert.throws(
          () =>
            createFileDestination({ path, append: false, maxRetries: invalid }),
          /maxRetries/,
        )
      }
      assert.throws(
        () => createLogger({ sync: false, minLength: invalid }),
        /minLength/,
      )
      assert.throws(
        () => createFdWriter({ fd: 1, sync: false, flushIntervalMs: invalid }),
        /flushIntervalMs/,
      )
      assert.throws(
        () => createFileDestination({ path, sync: false, minLength: invalid }),
        /minLength/,
      )
    }
    assert.throws(
      () => createFileDestination({ path, minLevel: 'bogus' }),
      /minLevel/,
    )
    assert.throws(
      () => createStdoutDestination({ flushIntervalMs: 2 ** 31 }),
      /flushIntervalMs/,
    )
    assert.throws(() => createLogger({ sync: 'false' }), /sync/)
    assert.throws(() => createLogger({ timestamp: 'local' }), /timestamp/)
    assert.throws(() => createBatchDestination({}), /send/)
    assert.throws(() => createFdWriter({ fd: -1 }), /fd/)
    const valid = createStdoutDestination({
      sync: false,
      minLength: 1,
      flushIntervalMs: 2 ** 31 - 1,
      minLevel: 'silent',
    })
    valid.writer.close()
    assert.equal(process.listenerCount('beforeExit'), before)
    assert.equal(readFileSync(path, 'utf8'), 'keep')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('validates structured configuration before allocating the default writer', () => {
  const before = process.listenerCount('beforeExit')
  for (const [option, values] of Object.entries({
    redact: [
      false,
      null,
      'token',
      { paths: 'token' },
      [123],
      [''],
      ['a..b'],
      { paths: ['a'], censor: 42 },
      { paths: ['a'], censor: null },
    ],
    mixin: [1, null, true, 'string', {}],
    serializers: [null, [], { req: 1 }, { err: null }, true],
    base: [null, 1, true, 'x', [], new Date(), new Error()],
  })) {
    for (const value of values)
      assert.throws(
        () => createLogger({ sync: false, [option]: value }),
        new RegExp(option),
      )
  }
  const log = createLogger({
    base: Object.create(null),
    redact: { paths: [], censor: '' },
  })
  for (const value of [null, [], 1, 'x', new Date(), undefined])
    assert.throws(() => log.child(value), /bindings/)
  log.close()
  assert.equal(process.listenerCount('beforeExit'), before)
})
