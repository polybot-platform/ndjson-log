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

it('keeps non-string messages valid, single-line and identical across sinks', () => {
  const hostile = {
    toString() {
      throw new Error('hostile')
    },
  }
  for (const [value, expected] of [
    [new Error('bad "x"\nline2'), 'Error: bad "x"\nline2'],
    [['a"b'], 'a"b'],
    [42, '42'],
    [10n, '10'],
    [Symbol('s'), 'Symbol(s)'],
    [hostile, '[Unserializable]'],
    [Object.create(null), '[Unserializable]'],
  ]) {
    for (const multi of [false, true]) {
      const { log, json, pretty } = capture({}, multi)
      log.error({ id: 1 }, value)
      assert.equal(json[0].indexOf('\n'), json[0].length - 1)
      assert.deepEqual(JSON.parse(json[0]), {
        level: 'error',
        id: 1,
        msg: expected,
      })
      if (multi) assert.ok(pretty[0].includes(expected.replace('\n', '\\n')))
    }
  }
  const { log, json } = capture()
  log.info({ msg: 'field' }, null)
  assert.equal(JSON.parse(json[0]).msg, 'field')
})

it('encodes messages of every length exactly like JSON.stringify', () => {
  const { log, json } = capture()
  for (const length of [0, 1, 23, 24, 25, 26, 500]) {
    for (const tail of [
      '',
      '"',
      '\\',
      '\n',
      '\x00',
      '\u2028',
      '😀',
      '\ud800',
    ]) {
      const msg = 'x'.repeat(length) + tail
      log.info(msg)
      assert.equal(
        json.pop(),
        `{"level":"info","msg":${JSON.stringify(msg)}}\n`,
      )
    }
  }
})

it('applies one entry limit to the whole record once fallback triggers', () => {
  const wide = () => {
    const out = { big: 1n }
    for (let i = 0; i < 9000; i++) out[`k${i}`] = i
    return out
  }
  const nodes = Array.from({ length: 60 }, (_, id) => ({ id }))
  for (const from of nodes)
    for (const to of nodes) if (from !== to) from[`n${to.id}`] = to

  for (const multi of [false, true]) {
    const { log, json } = capture({}, multi)
    log.info({ a: wide(), b: wide(), c: wide(), after: true })
    const siblings = JSON.parse(json[0])
    assert.equal(Object.keys(siblings.a).length, 9001)
    assert.ok(Object.keys(siblings.b).length < 1100)
    assert.deepEqual(Object.values(siblings.c), ['[Truncated]'])
    assert.equal(siblings.after, true)

    // Mutually linked nodes used to receive a fresh limit at every depth.
    log.info({ graph: nodes[0] })
    assert.match(json[1], /\[Circular\]/)
    assert.match(json[1], /\[Truncated\]/)
    assert.ok(json[1].length < 1_000_000, `line is ${json[1].length} bytes`)
  }
})

it('truncates inside the object where fallback starts', () => {
  const { log, json } = capture()
  const huge = { big: 1n }
  for (let i = 0; i < 20_000; i++) huge[`k${i}`] = i
  log.info({ huge, after: true })
  const record = JSON.parse(json[0])
  assert.equal(Object.keys(record.huge).length, 10_001)
  assert.equal(Object.values(record.huge).at(-1), '[Truncated]')
  assert.equal(record.after, true)
})

it('detects cycles through arrays regardless of earlier fields', () => {
  const { log, json } = capture()
  const node = { id: 1 }
  node.list = [node]
  log.info({ node })
  log.info({ at: new Date(0), node })
  const expected = { id: 1, list: ['[Circular]'] }
  assert.deepEqual(JSON.parse(json[0]).node, expected)
  assert.deepEqual(JSON.parse(json[1]).node, expected)
})

it('omits undefined values without dropping or overriding other fields', () => {
  const { log, json } = capture({ base: { user: 'base' } })
  const input = JSON.parse('{"__proto__":{"own":true},"keep":1}')
  Object.assign(input, {
    user: undefined,
    fn() {},
    sym: Symbol('s'),
    nested: { gone: undefined, kept: null },
    last: 2,
  })
  log.info(input)
  assert.equal(
    json[0],
    '{"level":"info","user":"base","__proto__":{"own":true},"keep":1,"nested":{"kept":null},"last":2}\n',
  )
  log.info({ gone: undefined })
  assert.equal(json[1], '{"level":"info","user":"base"}\n')
})

it('charges error causes and custom errors against the traversal budget', () => {
  let error = new Error('leaf')
  error.stack = ''
  for (let i = 0; i < 14; i++) {
    const parent = new Error('parent', { cause: error })
    parent.stack = ''
    parent.errors = error
    error = parent
  }
  const { log, json } = capture()
  log.error(error)
  assert.ok(json[0].includes('[Truncated]'))
  assert.ok(json[0].split('"type":"Error"').length < 10001)
})

it('contains proxies that start throwing during a call', () => {
  for (const multi of [false, true]) {
    const { log, json } = capture({}, multi)
    let checks = 0
    log.info(
      new Proxy(
        { id: 1 },
        {
          getPrototypeOf() {
            if (++checks > 1) throw Error('secret')
            return Object.prototype
          },
        },
      ),
    )
    const { proxy, revoke } = Proxy.revocable(
      {
        get first() {
          revoke()
          return 1
        },
      },
      {},
    )
    log.info(proxy)
    assert.equal(json.length, 2)
    for (const line of json) {
      assert.equal(JSON.parse(line).level, 'info')
      assert.doesNotMatch(line, /secret/)
    }
  }
})

it('reads successful and throwing getters once at every level', () => {
  for (const multi of [false, true]) {
    const { log, json } = capture({}, multi)
    let reads = 0,
      failures = 0
    const makeFields = () => ({
      get ok() {
        return ++reads
      },
      get bad() {
        failures++
        throw Error('secret')
      },
    })
    const input = makeFields()
    input.nested = makeFields()
    log.info(input)
    assert.equal(reads, 2)
    assert.equal(failures, 2)
    assert.deepEqual(JSON.parse(json[0]), {
      level: 'info',
      ok: 1,
      bad: '[Unserializable]',
      nested: { ok: 2, bad: '[Unserializable]' },
    })
  }
})

it('excludes inherited fields even when rebuilding records with omissions', () => {
  const { log, json } = capture()
  Object.defineProperty(Object.prototype, 'ndjsonInherited', {
    value: 'external',
    configurable: true,
    enumerable: true,
    writable: true,
  })
  try {
    log.info({ gone: undefined, nested: { gone: undefined, ok: 1 } })
  } finally {
    delete Object.prototype.ndjsonInherited
  }
  assert.deepEqual(JSON.parse(json[0]), { level: 'info', nested: { ok: 1 } })
})

it('does not coerce ignored positional arguments', () => {
  for (const multi of [false, true]) {
    const { log, json } = capture({}, multi)
    let calls = 0
    log.info('first', {
      toString() {
        calls++
        return 'ignored'
      },
    })
    assert.equal(calls, 0)
    assert.equal(JSON.parse(json[0]).msg, 'first')
  }
})

it('reuses the value of a non-callable toJSON getter', () => {
  const { log, json } = capture()
  let reads = 0
  const fields = {
    get toJSON() {
      return ++reads
    },
  }
  log.info({ fields })
  assert.equal(reads, 1)
  assert.equal(JSON.parse(json[0]).fields.toJSON, 1)
})
