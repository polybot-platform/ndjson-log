import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  createBatchDestination,
  createFdWriter,
  createFileDestination,
  createLogger,
  createPrettyDestination,
} from '../dist/index.js'

function createMemoryWriter() {
  const lines = []
  let flushes = 0
  let closed = false
  return {
    lines,
    get flushes() {
      return flushes
    },
    get closed() {
      return closed
    },
    write(chunk) {
      if (!closed) lines.push(chunk)
    },
    flush() {
      flushes += 1
    },
    close() {
      flushes += 1
      closed = true
    },
  }
}

const tempDirs = []

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'ndjson-log-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('ndjson-log JSON formatting', () => {
  it('emits valid NDJSON with ISO timestamp, base, mixin, fields, and msg', () => {
    const writer = createMemoryWriter()
    const log = createLogger({
      level: 'info',
      base: { env: 'production', pid: 42 },
      mixin: () => ({ requestId: 'req-123', tenantId: 't-1' }),
      destinations: [{ kind: 'json', writer }],
    })

    log.info({ method: 'POST', status: 201 }, 'Created resource')

    assert.equal(writer.lines.length, 1)
    assert.equal(writer.lines[0].endsWith('\n'), true)
    const entry = JSON.parse(writer.lines[0])
    assert.equal(entry.level, 'info')
    assert.equal(typeof entry.time, 'string')
    assert.equal(Number.isNaN(Date.parse(entry.time)), false)
    assert.equal(entry.env, 'production')
    assert.equal(entry.pid, 42)
    assert.equal(entry.requestId, 'req-123')
    assert.equal(entry.tenantId, 't-1')
    assert.equal(entry.method, 'POST')
    assert.equal(entry.status, 201)
    assert.equal(entry.msg, 'Created resource')
  })

  it('supports epoch millisecond timestamps and omitting timestamps', () => {
    const epochWriter = createMemoryWriter()
    const epochLog = createLogger({
      timestamp: 'epoch',
      destinations: [{ kind: 'json', writer: epochWriter }],
    })
    epochLog.info('epoch message')
    const epochEntry = JSON.parse(epochWriter.lines[0])
    assert.equal(typeof epochEntry.time, 'number')
    assert.equal(epochEntry.msg, 'epoch message')

    const noTimeWriter = createMemoryWriter()
    const noTimeLog = createLogger({
      timestamp: false,
      destinations: [{ kind: 'json', writer: noTimeWriter }],
    })
    noTimeLog.info('no time')
    const noTimeEntry = JSON.parse(noTimeWriter.lines[0])
    assert.equal('time' in noTimeEntry, false)
    assert.deepEqual(noTimeEntry, { level: 'info', msg: 'no time' })
  })

  it('handles plain messages and empty mixin results', () => {
    const writer = createMemoryWriter()
    const log = createLogger({
      mixin: () => ({}),
      destinations: [{ kind: 'json', writer }],
    })
    log.info('Server ready')
    const entry = JSON.parse(writer.lines[0])
    assert.deepEqual(Object.keys(entry).sort(), ['level', 'msg', 'time'])
    assert.equal(entry.msg, 'Server ready')
  })

  it('serializes Error instances, nested causes, enumerable props, and direct calls', () => {
    const writer = createMemoryWriter()
    const log = createLogger({
      level: 'error',
      destinations: [{ kind: 'json', writer }],
    })
    const cause = new Error('Socket closed')
    const err = Object.assign(new Error('Upstream failed', { cause }), {
      statusCode: 502,
      code: 'E_UPSTREAM',
    })

    log.error({ err, provider: 'openai' }, 'Request failed')
    log.error(err)

    assert.equal(writer.lines.length, 2)
    const first = JSON.parse(writer.lines[0])
    assert.equal(first.provider, 'openai')
    assert.equal(first.msg, 'Request failed')
    assert.equal(first.err.type, 'Error')
    assert.equal(first.err.message, 'Upstream failed')
    assert.equal(typeof first.err.stack, 'string')
    assert.equal(first.err.statusCode, 502)
    assert.equal(first.err.code, 'E_UPSTREAM')
    assert.equal(first.err.cause.message, 'Socket closed')

    const second = JSON.parse(writer.lines[1])
    assert.equal(second.msg, 'Upstream failed')
    assert.equal(second.err.statusCode, 502)
  })

  it('never throws on circular references or BigInt values', () => {
    const writer = createMemoryWriter()
    const log = createLogger({
      level: 'info',
      destinations: [{ kind: 'json', writer }],
    })
    const circular = { count: 9007199254740993n }
    circular.self = circular

    assert.doesNotThrow(() => log.info(circular, 'Complex payload'))
    const entry = JSON.parse(writer.lines[0])
    assert.equal(entry.count, '9007199254740993')
    assert.equal(entry.self, '[Circular]')
    assert.equal(entry.msg, 'Complex payload')
  })
})

describe('ndjson-log levels, dynamic setter, and child loggers', () => {
  it('filters below level, supports silent, and updates dynamically via setter', () => {
    const writer = createMemoryWriter()
    const log = createLogger({
      level: 'warn',
      destinations: [{ kind: 'json', writer }],
    })

    assert.equal(log.level, 'warn')
    assert.equal(log.isLevelEnabled('debug'), false)
    assert.equal(log.isLevelEnabled('warn'), true)

    log.trace('no')
    log.debug('no')
    log.info('no')
    log.warn('yes')
    log.error('yes')
    log.fatal('yes')
    assert.deepEqual(
      writer.lines.map((l) => JSON.parse(l).level),
      ['warn', 'error', 'fatal'],
    )

    log.level = 'debug'
    assert.equal(log.level, 'debug')
    assert.equal(log.isLevelEnabled('debug'), true)
    log.debug('now visible')
    assert.equal(writer.lines.length, 4)

    log.level = 'silent'
    assert.equal(log.isLevelEnabled('fatal'), false)
    log.fatal('silenced')
    assert.equal(writer.lines.length, 4)
  })

  it('inherits and isolates child bindings from parent', () => {
    const writer = createMemoryWriter()
    const parent = createLogger({
      base: { service: 'api' },
      destinations: [{ kind: 'json', writer }],
    })
    const child = parent.child({ worker: 'embeddings', attempt: 2 })
    const grandchild = child.child({ region: 'us-east' })

    parent.info('parent')
    child.info('child')
    grandchild.info('grandchild')

    const [p, c, g] = writer.lines.map((l) => JSON.parse(l))
    assert.equal(p.service, 'api')
    assert.equal(p.worker, undefined)
    assert.equal(c.service, 'api')
    assert.equal(c.worker, 'embeddings')
    assert.equal(c.attempt, 2)
    assert.equal(g.region, 'us-east')
    assert.equal(g.worker, 'embeddings')
  })
})

describe('ndjson-log redaction and custom serializers', () => {
  it('redacts top-level, nested, and wildcard paths without mutating input', () => {
    const writer = createMemoryWriter()
    const log = createLogger({
      redact: {
        paths: ['password', 'req.headers.authorization', '*.token'],
        censor: '***',
      },
      destinations: [{ kind: 'json', writer }],
    })

    const payload = {
      password: 'secret-value',
      req: { headers: { authorization: 'Bearer abc', accept: 'json' } },
      session: { token: 'tok-123', userId: 'u-1' },
    }
    log.info(payload, 'Login attempt')

    // Original object must stay untouched
    assert.equal(payload.password, 'secret-value')
    assert.equal(payload.req.headers.authorization, 'Bearer abc')
    assert.equal(payload.session.token, 'tok-123')

    const entry = JSON.parse(writer.lines[0])
    assert.equal(entry.password, '***')
    assert.equal(entry.req.headers.authorization, '***')
    assert.equal(entry.req.headers.accept, 'json')
    assert.equal(entry.session.token, '***')
    assert.equal(entry.session.userId, 'u-1')
  })

  it('applies custom serializers before JSON output', () => {
    const writer = createMemoryWriter()
    const log = createLogger({
      serializers: {
        req: (value) => {
          const req = value
          return { method: req.method, url: req.url }
        },
      },
      destinations: [{ kind: 'json', writer }],
    })

    log.info(
      { req: { method: 'GET', url: '/health', extra: 'dropped' } },
      'Incoming',
    )
    const entry = JSON.parse(writer.lines[0])
    assert.deepEqual(entry.req, { method: 'GET', url: '/health' })
  })
})

describe('ndjson-log pretty formatter', () => {
  it('inlines inlineField, omits ignored keys, toggles ANSI, and prints stacks', () => {
    const plainWriter = createMemoryWriter()
    const plainLog = createLogger({
      level: 'debug',
      base: { env: 'dev', pid: 1 },
      mixin: () => ({ requestId: 'req-abc', tenantId: 't-9' }),
      destinations: [
        createPrettyDestination({
          colorize: false,
          inlineField: 'requestId',
          ignore: ['pid', 'env', 'requestId', 'tenantId'],
          writer: plainWriter,
        }),
      ],
    })

    plainLog.info({ status: 200 }, 'Handled')
    assert.ok(
      plainWriter.lines[0].includes('INFO: [req-abc] Handled {"status":200}'),
    )
    assert.ok(!plainWriter.lines[0].includes('tenantId'))
    assert.ok(!plainWriter.lines[0].includes('\x1b['))

    const colorWriter = createMemoryWriter()
    const colorLog = createLogger({
      level: 'error',
      destinations: [
        createPrettyDestination({ colorize: true, writer: colorWriter }),
      ],
    })
    colorLog.error({ err: new Error('Boom') }, 'Exploded')
    assert.ok(colorWriter.lines[0].includes('\x1b['))
    assert.ok(colorWriter.lines[0].includes('ERROR'))
    assert.ok(colorWriter.lines[0].includes('Error: Boom'))
  })
})

describe('ndjson-log file, buffered, and batch destinations', () => {
  it('creates parent dirs and supports truncate and append modes', () => {
    const dir = makeTempDir()
    const logPath = join(dir, 'nested', 'app.log')

    const log1 = createLogger({
      destinations: [
        createFileDestination({ path: logPath, append: false, mkdir: true }),
      ],
    })
    log1.info('first')
    log1.close()

    const log2 = createLogger({
      destinations: [
        createFileDestination({ path: logPath, append: false, mkdir: true }),
      ],
    })
    log2.info('second')
    log2.close()

    const afterTruncate = readFileSync(logPath, 'utf8').trim().split('\n')
    assert.equal(afterTruncate.length, 1)
    assert.equal(JSON.parse(afterTruncate[0]).msg, 'second')

    const log3 = createLogger({
      destinations: [
        createFileDestination({ path: logPath, append: true, mkdir: true }),
      ],
    })
    log3.info('third')
    log3.close()

    const afterAppend = readFileSync(logPath, 'utf8').trim().split('\n')
    assert.equal(afterAppend.length, 2)
    assert.equal(JSON.parse(afterAppend[1]).msg, 'third')
    const reopened = createLogger({
      destinations: [createFileDestination({ path: logPath })],
    })
    reopened.info('fourth')
    reopened.close()
    assert.deepEqual(
      readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).msg),
      ['second', 'third', 'fourth'],
    )
  })

  it('buffers writes when sync is false and flushes on threshold or flush()', () => {
    const dir = makeTempDir()
    const logPath = join(dir, 'buffered.log')
    const log = createLogger({
      destinations: [
        createFileDestination({
          path: logPath,
          sync: false,
          minLength: 200,
          flushIntervalMs: 60_000,
        }),
      ],
    })

    log.info('short')
    assert.equal(readFileSync(logPath, 'utf8'), '')

    log.info({ payload: 'x'.repeat(220) }, 'overflow')
    assert.equal(readFileSync(logPath, 'utf8').trim().split('\n').length, 2)

    log.info('pending')
    assert.equal(readFileSync(logPath, 'utf8').trim().split('\n').length, 2)

    log.flush()
    assert.equal(readFileSync(logPath, 'utf8').trim().split('\n').length, 3)
    log.close()
  })

  it('fans out across destinations with independent minLevel filters', () => {
    const prettyWriter = createMemoryWriter()
    const jsonWriter = createMemoryWriter()
    const log = createLogger({
      level: 'debug',
      destinations: [
        createPrettyDestination({
          colorize: false,
          minLevel: 'warn',
          writer: prettyWriter,
        }),
        { kind: 'json', minLevel: 'debug', writer: jsonWriter },
      ],
    })

    log.debug('debug only')
    log.warn('warn both')

    assert.equal(jsonWriter.lines.length, 2)
    assert.equal(prettyWriter.lines.length, 1)
    assert.ok(prettyWriter.lines[0].includes('WARN'))

    log.close()
    assert.equal(prettyWriter.closed, true)
    assert.equal(jsonWriter.closed, true)
  })

  it('ignores writes after close() on fd writer', () => {
    const writer = createFdWriter({ fd: 1, closeOnExit: false, sync: true })
    writer.close()
    assert.doesNotThrow(() => writer.write('ignored\n'))
  })

  it('batches async sends, respects maxQueueSize, handles errors, and awaits flushAsync()', async () => {
    const received = []
    const errors = []
    let shouldFail = false

    const dest = createBatchDestination({
      maxBatchSize: 2,
      flushIntervalMs: 60_000,
      maxQueueSize: 3,
      send: async (batch) => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        if (shouldFail) throw new Error('collector down')
        received.push(batch.map((line) => JSON.parse(line).msg))
      },
      onError: (err, batch) => {
        errors.push({ err, count: batch.length })
      },
    })

    const log = createLogger({ destinations: [dest] })
    log.info('one')
    assert.equal(received.length, 0)
    log.info('two') // hits maxBatchSize=2, triggers async dispatch
    await log.flushAsync()
    assert.deepEqual(received, [['one', 'two']])

    shouldFail = true
    log.info('fail-1')
    log.info('fail-2')
    await log.flushAsync()
    assert.equal(errors.length, 1)
    assert.equal(errors[0].count, 2)
    assert.equal(errors[0].err.message, 'collector down')
    log.close()

    // Drop-oldest backpressure check
    const kept = []
    const boundedLog = createLogger({
      destinations: [
        createBatchDestination({
          maxBatchSize: 100,
          maxQueueSize: 3,
          flushIntervalMs: 60_000,
          send: async (batch) => {
            kept.push(...batch.map((line) => JSON.parse(line).msg))
          },
        }),
      ],
    })
    boundedLog.info('a')
    boundedLog.info('b')
    boundedLog.info('c')
    boundedLog.info('d')
    boundedLog.info('e')
    await boundedLog.flushAsync()
    assert.deepEqual(kept, ['c', 'd', 'e'])
    boundedLog.close()
  })

  it('flushes batch destination automatically on timer', async () => {
    const received = []
    const log = createLogger({
      destinations: [
        createBatchDestination({
          maxBatchSize: 10,
          flushIntervalMs: 25,
          send: (batch) => {
            received.push(batch.length)
          },
        }),
      ],
    })
    log.info('timed')
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.deepEqual(received, [1])
    log.close()
  })
})
