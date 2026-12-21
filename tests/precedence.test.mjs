import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createLogger, createPrettyDestination } from '../dist/index.js'

function capture(options, pretty = false) {
  const json = [],
    human = []
  const writer = (lines) => ({
    write: (line) => lines.push(line),
    flush() {},
    close() {},
  })
  const destinations = [{ kind: 'json', writer: writer(json) }]
  if (pretty)
    destinations.push(
      createPrettyDestination({
        writer: writer(human),
        colorize: false,
        inlineField: 'trace',
      }),
    )
  return { log: createLogger({ ...options, destinations }), json, human }
}
for (const pretty of [true, false]) {
  it(`resolves bindings, mixin, and explicit fields once (pretty=${pretty})`, () => {
    const { log, json, human } = capture(
      {
        timestamp: false,
        base: {
          tenant: 'root',
          region: 'old',
          level: 'fatal',
          msg: 'old',
          time: 123,
        },
        mixin: () => ({ tenant: 'context', trace: 'stale' }),
      },
      pretty,
    )
    const nested = log
      .child({ tenant: 'child', region: 'child' })
      .child({ region: 'new' })
    nested.info(
      {
        tenant: 'call',
        trace: 'fresh',
        level: 'warn',
        msg: 'extra',
        time: 'bad',
      },
      'ok',
    )
    const line = json[0]
    assert.deepEqual(JSON.parse(line), {
      tenant: 'call',
      region: 'new',
      trace: 'fresh',
      level: 'info',
      msg: 'ok',
    })
    for (const key of ['tenant', 'region', 'trace', 'level', 'msg'])
      assert.equal(line.split(`"${key}":`).length, 2)
    if (pretty) {
      assert.match(human[0], /INFO: \[fresh\] ok /)
      assert.doesNotMatch(
        human[0],
        /old|stale|context|root|child|extra|bad|fatal|warn/,
      )
      assert.deepEqual(JSON.parse(human[0].slice(human[0].indexOf('{'))), {
        tenant: 'call',
        region: 'new',
      })
    }
  })
}
it('protects reserved fields and escaped keys on the single JSON path', () => {
  const { log, json } = capture({ base: { 'a"b': 1 } })
  log.info({ 'a"b': 2, level: 'debug', time: 3, msg: 'field' }, 'real')
  log.warn({
    toJSON: () => ({ level: 'fake', time: 0, msg: 'fallback', 'a"b': 3 }),
  })
  for (const line of json) {
    for (const key of ['level', 'time', 'msg', 'a\\"b'])
      assert.equal(line.split(`"${key}":`).length, 2)
  }
  assert.equal(JSON.parse(json[0]).msg, 'real')
  assert.equal(JSON.parse(json[1]).msg, 'fallback')
  assert.equal(JSON.parse(json[1]).level, 'warn')
})
it('resolves conflicts in logger output without changing nested fields', () => {
  const { log, json } = capture({
    timestamp: false,
    base: { level: 'other', same: 1 },
  })
  log.info({ same: 2, inner: { level: 'nested' } })
  const [line] = json
  assert.equal(line.split('"same":').length, 2)
  assert.deepEqual(JSON.parse(line), {
    level: 'info',
    same: 2,
    inner: { level: 'nested' },
  })
})

it('keeps single-field mixins equivalent across JSON and pretty routes', () => {
  for (const [key, value] of [
    ['requestId', 'req-1'],
    ['', 0],
    ['__proto__', 42],
    ['nested', true],
    ['id', -0],
    ['id', NaN],
    ['a"b\n', 'escaped\n"\\'],
    ['id', '\ud800'],
    ['level', 'fatal'],
    ['time', 123],
    ['msg', 'context'],
    ['region', 'south'],
  ]) {
    const results = []
    for (const pretty of [false, true]) {
      let calls = 0,
        reads = 0
      const context = Object.freeze({
        get [key]() {
          reads++
          return value
        },
      })
      const { log, json } = capture(
        {
          timestamp: false,
          base: { region: 'north' },
          mixin: () => {
            calls++
            return context
          },
        },
        pretty,
      )
      log.info('message')
      log.info({ [key]: undefined })
      log.info({ [key]: 'call' })
      log.info({ msg: 'fallback', level: 'fake' })
      assert.equal(calls, 4)
      assert.equal(reads, 4)
      assert.equal(
        json[2].split(`${JSON.stringify(key)}:`).length - 1,
        key === 'time' ? 0 : 1,
      )
      results.push(json.map((line) => JSON.parse(line)))
    }
    assert.deepEqual(results[0], results[1])
  }
})

it('observes changing request context and honors serializers and redaction', () => {
  const context = { requestId: 'first' }
  for (const options of [
    {},
    { redact: ['requestId'] },
    { serializers: { requestId: (v) => v.toUpperCase() } },
  ]) {
    context.requestId = 'first'
    const { log, json } = capture({ ...options, mixin: () => context })
    log.info('one')
    context.requestId = 'second'
    log.info('two')
    assert.deepEqual(
      json.map((line) => JSON.parse(line).requestId),
      options.redact
        ? ['[REDACTED]', '[REDACTED]']
        : options.serializers
          ? ['FIRST', 'SECOND']
          : ['first', 'second'],
    )
  }
})
