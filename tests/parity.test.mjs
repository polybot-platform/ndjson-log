import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createLogger, createPrettyDestination } from '../dist/index.js'

function capture(options = {}, multi = false) {
  const json = [],
    pretty = []
  const writer = (lines) => ({
    write: (line) => lines.push(line),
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

it('serializes errors consistently at any key and depth across destinations and options', () => {
  const reason = Object.assign(
    new Error('boom', { cause: new Error('original') }),
    { code: 'E_TIMEOUT', statusCode: 504 },
  )
  const fields = {
    cause: reason,
    reason,
    nested: { err: reason },
    items: [reason],
    date: new Date(0),
  }
  const results = []
  for (const multi of [false, true]) {
    for (const options of [
      {},
      { redact: ['unused'] },
      { serializers: { other: String } },
    ]) {
      const { log, json } = capture(
        { ...options, mixin: () => ({ context: { failure: reason } }) },
        multi,
      )
      log.error(fields, 'failed')
      log.error({ reason })
      log.error({ nested: { err: reason } })
      log.error({ items: [reason] })
      log.error(reason)
      results.push(json.map((line) => JSON.parse(line)))
    }
  }
  for (const records of results) {
    assert.deepEqual(records, results[0])
    const [record, onlyReason, nested, items, direct] = records
    for (const err of [
      record.cause,
      record.reason,
      record.nested.err,
      record.items[0],
      record.context.failure,
      onlyReason.reason,
      nested.nested.err,
      items.items[0],
      direct.err,
    ]) {
      assert.equal(err.message, 'boom')
      assert.equal(err.cause.message, 'original')
      assert.equal(err.statusCode, 504)
      assert.equal(err.code, 'E_TIMEOUT')
    }
  }
})

it('keeps pretty error metadata and causes when stacks or messages are redacted', () => {
  for (const redact of [[], ['err.message'], ['err.stack']]) {
    const { log, pretty } = capture({ redact: [...redact, 'err.token'] }, true)
    const err = Object.assign(
      new Error('sensitive', { cause: new Error('upstream') }),
      { code: 'E_TEST', token: 'private', statusCode: 503, custom: 'extra' },
    )
    log.error(err)
    log.error({ err }, 'failed')
    for (const line of pretty) {
      for (const part of ['E_TEST', 'upstream', '503', 'extra'])
        assert.ok(line.includes(part), line)
      assert.doesNotMatch(line, /private/)
      if (redact.includes('err.message')) assert.doesNotMatch(line, /sensitive/)
      if (!redact.length) assert.equal(line.split('Error: sensitive').length, 2)
    }
  }
})

it('ignores broken context without losing explicit fields or creating duplicate keys', () => {
  const fail = () => {
    throw new Error('private')
  }
  for (const multi of [false, true]) {
    for (const mixin of [
      fail,
      () => [1],
      () => 1,
      () => true,
      () => null,
      () => undefined,
      () => new Date(),
      () => new Proxy({}, { has: fail }),
      () => new Proxy({}, { ownKeys: fail }),
      () => new Proxy({}, { getPrototypeOf: fail }),
    ]) {
      const { log, json } = capture({ mixin, base: { region: 'north' } }, multi)
      log.info([2], 'ok')
      assert.equal(json[0].split('"value":').length, 2)
      assert.deepEqual(JSON.parse(json[0]), {
        level: 'info',
        region: 'north',
        value: [2],
        msg: 'ok',
      })
    }
  }
})

it('projects before redaction exactly once and never mutates returned objects', () => {
  for (const multi of [false, true]) {
    const calls = []
    const result = Object.freeze({
      token: 'secret',
      nested: [new Error('inner')],
      toJSON() {
        throw Error('second projection')
      },
    })
    const source = {
      toJSON(key) {
        calls.push(key)
        return result
      },
    }
    const { log, json, pretty } = capture(
      { redact: ['user.token', 'items.*.token'] },
      multi,
    )
    log.info({ user: source, items: [source] })
    assert.deepEqual(calls, ['user', '0'])
    assert.equal(result.token, 'secret')
    const record = JSON.parse(json[0])
    assert.equal(record.user.token, '[REDACTED]')
    assert.equal(record.items[0].nested[0].message, 'inner')
    assert.doesNotMatch([...json, ...pretty].join(''), /secret/)
  }
})

it('protects redacted snapshots from boxed value overrides and throwing projections', () => {
  const { log, json, pretty } = capture({ redact: ['boxed.token'] }, true)
  const boxed = Object.assign(Object('public'), {
    valueOf: () => ({ toJSON: () => ({ token: 'secret' }) }),
  })
  log.info({
    boxed,
    bad: {
      token: 'secret',
      toJSON() {
        throw Error('secret')
      },
    },
  })
  assert.doesNotMatch([...json, ...pretty].join(''), /secret/)
  assert.equal(JSON.parse(json[0]).boxed, 'public')
  assert.equal(JSON.parse(json[0]).bad, '[Unserializable]')
})

it('reads a getter once per record and does not rerun serializers on collisions', () => {
  let reads = 0,
    serializations = 0
  const input = {
    get field() {
      reads++
      return { reason: new Error('boom') }
    },
  }
  for (const multi of [false, true]) {
    const { log, json } = capture(
      {
        base: { field: 1 },
        serializers: {
          field: (obj) => {
            serializations++
            return obj
          },
        },
      },
      multi,
    )
    log.info(input)
    assert.equal(JSON.parse(json[0]).field.reason.message, 'boom')
  }
  assert.equal(reads, 2)
  assert.equal(serializations, 4)
})

it('single-pass direct path reads getters once and matches snapshot parity', () => {
  let reads = 0
  const shared = { ok: true, count: 3 }
  const input = {
    get dynamic() {
      reads++
      return 'value'
    },
    'quote"key\\line\n': 'a"b\\c\n\t\x00😀',
    inf: Number.POSITIVE_INFINITY,
    nan: Number.NaN,
    skipUndef: undefined,
    skipFn: () => 1,
    skipSym: Symbol('s'),
    first: shared,
    second: shared,
    nested: { err: Object.assign(new Error('inner'), { code: 'E_INNER' }) },
  }
  const direct = capture({}, false)
  const multi = capture({}, true)
  direct.log.info(input, 'msg\n"ok"')
  multi.log.info(input, 'msg\n"ok"')
  assert.equal(reads, 2)
  assert.deepEqual(JSON.parse(direct.json[0]), JSON.parse(multi.json[0]))
  assert.equal(JSON.parse(direct.json[0]).nested.err.code, 'E_INNER')

  // Ancestor cycle and 64-level depth limit on the direct path
  const cyclic = { id: 1 }
  cyclic.self = cyclic
  let deep = { leaf: true }
  for (let i = 0; i < 70; i++) deep = { next: deep }
  direct.log.info({ cyclic, deep }, 'graph')
  const graph = JSON.parse(direct.json[1])
  assert.equal(graph.cyclic.self, '[Circular]')
  assert.match(direct.json[1], /\[MaxDepth\]/)
})
