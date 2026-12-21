import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createLogger } from '../dist/index.js'

function capture(options = {}) {
  const entries = []
  const writer = {
    write(line) {
      assert.equal(line.indexOf('\n'), line.length - 1)
      const entry = JSON.parse(line)
      assert.ok(entry && typeof entry === 'object' && !Array.isArray(entry))
      entries.push(entry)
    },
    flush() {},
    close() {},
  }
  const log = createLogger({
    timestamp: false,
    ...options,
    destinations: [{ kind: 'json', writer }],
  })
  return { log, entries }
}

it('wraps non-record values without corrupting JSON or losing messages', () => {
  const { log, entries } = capture()
  for (const [input, expected] of [
    [
      [1, 2],
      [1, 2],
    ],
    [[1n], ['1']],
    [new Date(0), new Date(0).toISOString()],
    [new Date(Number.NaN), null],
    [null, null],
    [false, false],
    [42, 42],
    [2n, '2'],
    [{ toJSON: () => ['\n'] }, ['\n']],
    [{ toJSON: () => 'test\n"escaped"' }, 'test\n"escaped"'],
    [{ toJSON: () => null }, null],
    [{ toJSON: () => 123 }, 123],
  ]) {
    log.info(input)
    log.info(input, 'first\nsecond')
    const record = { level: 'info', value: expected }
    assert.deepEqual(entries.splice(0), [
      record,
      { ...record, msg: 'first\nsecond' },
    ])
  }
})

it('preserves object fields and omits unrepresentable values', () => {
  const { log, entries } = capture({
    serializers: { err: () => undefined, omit: () => undefined },
  })
  log.info({ toJSON: () => ({ key: 1 }) })
  log.info({ toJSON: () => undefined })
  log.info({ omit: 1 }, 'ok')
  log.info(Symbol('ignored'))
  log.info(undefined)
  log.info(() => {})
  log.error(new Error('hidden'), 'handled')
  assert.deepEqual(entries, [
    { level: 'info', key: 1 },
    { level: 'info' },
    { level: 'info', msg: 'ok' },
    { level: 'info' },
    { level: 'info' },
    { level: 'info' },
    { level: 'error', msg: 'handled' },
  ])
})
