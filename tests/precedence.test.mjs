import assert from 'node:assert/strict'
import { it } from 'node:test'
import {
  createLogger,
  createPrettyDestination,
  formatJsonLine,
  serializeBindings,
} from '../dist/index.js'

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
it('resolves conflicts in the exported formatter without changing nested fields', () => {
  const line = formatJsonLine({
    level: 'info',
    timestamp: false,
    baseFragment: serializeBindings({ level: 'other', same: 1 }),
    fields: { same: 2, inner: { level: 'nested' } },
  })
  assert.equal(line.split('"same":').length, 2)
  assert.deepEqual(JSON.parse(line), {
    level: 'info',
    same: 2,
    inner: { level: 'nested' },
  })
})
