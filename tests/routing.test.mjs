import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createLogger, createPrettyDestination } from '../dist/index.js'

function sink(minLevel, kind = 'json') {
  const lines = []
  const writer = {
    write: (line) => lines.push(line),
    flush() {},
    close() {},
  }
  const dest =
    kind === 'json'
      ? { kind, writer, minLevel }
      : createPrettyDestination({ writer, minLevel, colorize: false })
  return { dest, lines }
}

it('skips work for levels that no destination accepts', () => {
  let mixins = 0
  const warn = sink('warn')
  const error = sink('error', 'pretty')
  const log = createLogger({
    level: 'trace',
    mixin: () => ({ call: ++mixins }),
    destinations: [warn.dest, error.dest],
  })
  const child = log.child({ child: true })
  for (const logger of [log, child]) {
    logger.info('ignored')
    assert.equal(logger.isLevelEnabled('info'), false)
    assert.equal(logger.isLevelEnabled('warn'), true)
    assert.equal(logger.isLevelEnabled('silent'), false)
    assert.equal(logger.isLevelEnabled('unknown'), false)
  }
  assert.equal(mixins, 0)

  child.warn('one')
  child.error('two')
  assert.equal(mixins, 2)
  assert.deepEqual([warn.lines.length, error.lines.length], [2, 1])

  log.level = 'error'
  log.warn('below the logger threshold')
  assert.equal(log.isLevelEnabled('warn'), false)
  assert.equal(warn.lines.length, 2)
})

it('renders the same JSON for one, several and mixed destinations', () => {
  const inputs = [
    ['text'],
    [{ a: 1, list: [1, 'x', null, undefined, Number.NaN, { b: 2 }] }, 'msg'],
    [{ level: 'fatal', time: 0, service: 'call', msg: 'field' }],
    [new Error('boom')],
    [[1, 2]],
    [undefined, 'msg'],
  ]
  for (const base of [{ service: 'api' }, { service: 'api', msg: 'base' }]) {
    const run = (extra) => {
      const first = sink()
      const log = createLogger({
        base,
        timestamp: false,
        mixin: () => ({ requestId: 'r1' }),
        destinations: [first.dest, ...extra],
      })
      for (const args of inputs) log.error(...args)
      return first.lines
    }
    const second = sink()
    const single = run([])
    assert.equal(single.length, inputs.length)
    assert.deepEqual(run([second.dest]), single)
    assert.deepEqual(second.lines, single)
    assert.deepEqual(
      run([sink(undefined, 'pretty').dest]).map(JSON.parse),
      single.map(JSON.parse),
    )
  }
})

it('keeps every inner error of an AggregateError, with redaction', async () => {
  const failure = await Promise.any([
    Promise.reject(new Error('first')),
    Promise.reject(Object.assign(new Error('second'), { token: 'secret' })),
  ]).catch((error) => error)
  const json = sink()
  const pretty = sink(undefined, 'pretty')
  const log = createLogger({
    redact: ['err.errors.*.token'],
    destinations: [json.dest, pretty.dest],
  })
  log.error(failure)
  const { err } = JSON.parse(json.lines[0])
  assert.equal(err.type, 'AggregateError')
  assert.deepEqual(
    err.errors.map((error) => error.message),
    ['first', 'second'],
  )
  assert.equal(err.errors[1].token, '[REDACTED]')
  assert.match(pretty.lines[0], /second/)
  assert.doesNotMatch(json.lines[0] + pretty.lines[0], /secret/)

  // Many libraries attach an enumerable list instead.
  let reads = 0
  const custom = Object.defineProperty(new Error('invalid'), 'errors', {
    enumerable: true,
    get: () => [`read ${++reads}`],
  })
  log.error({ custom })
  assert.deepEqual(JSON.parse(json.lines[1]).custom.errors, ['read 1'])
})

it('never throws into the caller for hostile Proxies', () => {
  const trap = () => {
    throw new Error('hostile')
  }
  const revoked = Proxy.revocable({}, {})
  revoked.revoke()
  const proxies = [
    revoked.proxy,
    new Proxy({}, { getPrototypeOf: trap }),
    new Proxy({}, { ownKeys: trap }),
    new Proxy({ a: 1 }, { getOwnPropertyDescriptor: trap }),
    new Proxy({ a: 1 }, { get: trap, has: trap }),
  ]
  for (const kind of ['json', 'pretty']) {
    for (const serializers of [undefined, { a: String }]) {
      const json = sink()
      const log = createLogger({
        serializers,
        destinations: [json.dest, sink(undefined, kind).dest],
      })
      for (const proxy of proxies) {
        log.info(proxy, 'kept')
        assert.equal(JSON.parse(json.lines.pop()).msg, 'kept')
        log.info({ proxy }, 'kept')
        assert.equal(JSON.parse(json.lines.pop()).msg, 'kept')
      }
    }
  }
})
