import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createLogger, createPrettyDestination } from '../dist/index.js'

function capture(options = {}, multi = true) {
  const json = [],
    pretty = []
  const writer = (out) => ({
    write(line) {
      out.push(line)
    },
    flush() {},
    close() {},
  })
  const destinations = [{ kind: 'json', writer: writer(json) }]
  if (multi)
    destinations.push(
      createPrettyDestination({ writer: writer(pretty), colorize: false }),
    )
  return {
    log: createLogger({ timestamp: false, ...options, destinations }),
    json,
    pretty,
  }
}
const fail = () => {
  throw new Error('secret-exception')
}
it('contains throwing getters on normal, error and binding fields', () => {
  const obj = Object.freeze({
    get err() {
      return fail()
    },
    get bad() {
      return fail()
    },
    ok: 1,
  })
  for (const multi of [false, true]) {
    const { log, json, pretty } = capture({}, multi)
    log.info(obj)
    log.child(obj).info('bound')
    const error = new Error('safe')
    Object.defineProperty(error, 'stack', { get: fail })
    log.error(error)
    assert.equal(json.length, 3)
    assert.equal(JSON.parse(json[0]).ok, 1)
    assert.equal(JSON.parse(json[1]).bad, '[Unserializable]')
    assert.equal(JSON.parse(json[2]).err.message, 'safe')
    assert.doesNotMatch([...json, ...pretty].join(''), /secret-/)
  }
})

it('never exposes raw data or exception text when a serializer fails', () => {
  const { log, json, pretty } = capture({
    serializers: { user: fail, err: fail },
    redact: ['nested.token', 'bad'],
  })
  const input = Object.freeze({
    user: 'secret-user',
    bad: 'secret-bad',
    nested: { token: 'secret-token', id: 1n },
    other: { raw: 'secret-raw', toJSON: fail },
  })
  log.info(input, 'ok')
  log.error(new Error('secret-original'))
  assert.doesNotMatch([...json, ...pretty].join(''), /secret-/)
  assert.equal(JSON.parse(json[0]).user, '[Unserializable]')
  assert.equal(JSON.parse(json[0]).nested.token, '[REDACTED]')
  assert.equal(JSON.parse(json[0]).nested.id, '1')
  assert.equal(input.user, 'secret-user')
})

it('tracks ancestors only across objects, arrays and Error causes', () => {
  const shared = { id: 2n }
  const array = [shared]
  const err = new Error('cause')
  err.cause = err
  const obj = {
    a: shared,
    b: shared,
    list: [array, array],
    err,
    again: err,
    invalid: new Date(NaN),
  }
  obj.self = obj
  const { log, json } = capture()
  log.info(obj)
  const record = JSON.parse(json[0])
  assert.deepEqual(record.a, { id: '2' })
  assert.deepEqual(record.a, record.b)
  assert.deepEqual(record.list[0], record.list[1])
  assert.deepEqual(record.err, record.again)
  assert.equal(record.err.cause.message, '[Circular]')
  assert.equal(record.invalid, null)
  assert.equal(record.self, '[Circular]')
  log.info(obj)
  assert.deepEqual(JSON.parse(json[1]), record)
})

it('limits fallback traversal for excessively deep input on both sinks', () => {
  let deep = { id: 1n }
  for (let i = 0; i < 30000; i++) deep = { next: deep }
  const { log, json, pretty } = capture()
  log.info({ forceFallback: 1n, deep }, 'deep')
  assert.equal(JSON.parse(json[0]).msg, 'deep')
  for (const line of [json[0], pretty[0]]) assert.match(line, /\[MaxDepth\]/)
})

it('bounds fallback expansion of shared branches and protects throwing toJSON accessors', () => {
  let branch = { leaf: 1 }
  for (let i = 0; i < 24; i++) branch = { left: branch, right: branch }
  const { log, json } = capture()
  log.info({
    bigint: 1n,
    protected: {
      get toJSON() {
        return fail()
      },
      private: 'secret-raw',
    },
    branch,
  })
  assert.match(json[0], /\[Truncated\]/)
  assert.doesNotMatch(json[0], /secret-/)
  assert.equal(JSON.parse(json[0]).protected, '[Unserializable]')
})

it('omits undefined and symbol properties while preserving array positions and bindings', () => {
  for (const multi of [false, true]) {
    const { log, json } = capture({ base: { id: 'base' } }, multi)
    log.info({
      id: undefined,
      ignored: Symbol('private'),
      nested: { omitted: undefined, kept: null },
      items: [undefined, Symbol('private')],
    })
    assert.deepEqual(JSON.parse(json[0]), {
      level: 'info',
      id: 'base',
      nested: { kept: null },
      items: [null, null],
    })
    log.close()
  }
})
