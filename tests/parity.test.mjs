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
