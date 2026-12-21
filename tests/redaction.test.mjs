import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createLogger, createPrettyDestination } from '../dist/index.js'

function capture(options, inlineField) {
  const json = []
  const pretty = []
  const writer = (lines) => ({
    write(chunk) {
      lines.push(chunk)
    },
    flush() {},
    close() {},
  })
  const logger = createLogger({
    ...options,
    destinations: [
      { kind: 'json', writer: writer(json) },
      createPrettyDestination({
        colorize: false,
        inlineField,
        writer: writer(pretty),
      }),
    ],
  })
  return { logger, json, pretty }
}

it('redacts bindings and inline values from every source on both destinations', () => {
  const base = Object.freeze({ password: 'secret-base', trace: 'secret-trace' })
  const child = Object.freeze({
    account: Object.freeze({ token: 'secret-child' }),
  })
  let context
  const { logger, json, pretty } = capture(
    {
      base,
      mixin: () => context,
      redact: { paths: ['password', 'trace', '*.token'], censor: 'hidden' },
    },
    'trace',
  )
  const log = logger.child(child)
  log.info('base')
  context = Object.freeze({ trace: 'secret-mixin' })
  log.info('mixin')
  log.info(Object.freeze({ trace: 'secret-field' }), 'fields')
  for (const line of [...json, ...pretty]) assert.doesNotMatch(line, /secret-/)
  for (const line of pretty) {
    assert.match(line, /\[hidden\]/)
    assert.match(line, /"password":"hidden"/)
    assert.match(line, /"account":\{"token":"hidden"\}/)
  }
  assert.equal(JSON.parse(json[0]).account.token, 'hidden')
  assert.equal(child.account.token, 'secret-child')
})

it('uses serialized values for inline text and redacts serializer output', () => {
  const { logger, json, pretty } = capture(
    {
      base: { trace: 'secret-base', request: 'secret-request' },
      serializers: { trace: () => 'safe', request: (token) => ({ token }) },
      redact: ['request.token'],
    },
    'trace',
  )
  logger.info('test')
  assert.match(pretty[0], /\[safe\]/)
  assert.match(pretty[0], /"token":"\[REDACTED\]"/)
  assert.doesNotMatch(json[0] + pretty[0], /secret-/)
})

it('redacts direct and wrapped errors while preserving safe stack traces', () => {
  const { logger, json, pretty } = capture({
    redact: ['*.token', 'err.cause.message'],
  })
  const cause = new Error('secret-cause')
  const err = Object.assign(new Error('public', { cause }), {
    token: 'secret-token',
  })
  logger.error(err)
  logger.error({ err }, 'wrapped')
  for (const line of [...json, ...pretty]) assert.doesNotMatch(line, /secret-/)
  for (const line of json) {
    const output = JSON.parse(line)
    assert.equal(output.err.token, '[REDACTED]')
    assert.equal(output.err.cause.message, '[REDACTED]')
    assert.equal(output.err.message, 'public')
  }
  for (const line of pretty) assert.match(line, /Error: public/)
  assert.equal(cause.message, 'secret-cause')
  assert.equal(err.token, 'secret-token')
})

it('protects derived messages and stacks when error fields are censored', () => {
  const err = new Error('secret-message')
  for (const path of ['err', 'err.message', '*.message']) {
    const { logger, json, pretty } = capture({ redact: [path] })
    logger.error(err)
    logger.error({ err }, 'explicit')
    for (const line of [...json, ...pretty])
      assert.doesNotMatch(line, /secret-/)
    assert.equal(JSON.parse(json[1]).msg, 'explicit')
    assert.match(pretty[1], /explicit/)
  }
  assert.equal(err.message, 'secret-message')
})

it('redacts direct and wrapped custom error serializer output', () => {
  const err = new Error('secret-original')
  const { logger, json, pretty } = capture({
    serializers: {
      err: (value) => ({ message: 'safe', token: value.message }),
    },
    redact: ['err.token'],
  })
  logger.error(err)
  logger.error({ err })
  for (const line of [...json, ...pretty]) {
    assert.doesNotMatch(line, /secret-/)
    assert.match(line, /safe/)
    assert.match(line, /\[REDACTED\]/)
  }
  assert.equal(JSON.parse(json[0]).msg, 'safe')
})

it('respects err.stack alone without masking the public message', () => {
  const { logger, json, pretty } = capture({ redact: ['err.stack'] })
  const err = new Error('public')
  err.stack = 'secret-stack'
  logger.error(err)
  logger.error({ err }, 'public')
  for (const line of [...json, ...pretty]) {
    assert.doesNotMatch(line, /secret-stack/)
    assert.match(line, /public/)
  }
  assert.equal(err.stack, 'secret-stack')
})

it('matches fields produced by toJSON before formatting either destination', () => {
  const { logger, json, pretty } = capture({ redact: ['user.token'] })
  logger.info({ user: { toJSON: () => ({ token: 'secret-token' }) } })
  for (const line of [...json, ...pretty]) {
    assert.doesNotMatch(line, /secret-/)
    assert.match(line, /\[REDACTED\]/)
  }
})
