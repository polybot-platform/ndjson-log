import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const GUIDE_PATH = resolve(
  import.meta.dirname,
  '..',
  'docs/migrating-from-winston.md',
)
const DIST_URL = pathToFileURL(
  resolve(import.meta.dirname, '..', 'dist/index.js'),
).href

const EXPECTED_EXAMPLES = [
  'levels',
  'json-timestamps',
  'child-bindings',
  'request-context',
  'errors',
  'pretty-output',
  'file-and-batch',
]

function extractExamples(markdown) {
  const examples = new Map()
  const pattern =
    /```js\r?\n\/\/ ndjson-log-example: ([^\r\n]+)\r?\n([\s\S]*?)```/g
  for (const match of markdown.matchAll(pattern)) {
    const name = match[1].trim()
    assert.equal(examples.has(name), false, `duplicate example: ${name}`)
    examples.set(name, match[2])
  }
  return examples
}

function readOptional(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function runExample(source) {
  const dir = mkdtempSync(join(tmpdir(), 'ndjson-winston-migration-'))
  try {
    const scriptPath = join(dir, 'example.mjs')
    const rewritten = source.replaceAll(
      "'ndjson-log'",
      JSON.stringify(DIST_URL),
    )
    writeFileSync(scriptPath, rewritten, 'utf8')
    const result = spawnSync(process.execPath, [scriptPath], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 10_000,
    })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.equal(result.stderr, '')
    return {
      stdout: result.stdout,
      errorLog: readOptional(join(dir, 'logs', 'error.log')),
      combinedLog: readOptional(join(dir, 'logs', 'combined.log')),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function parseLines(text) {
  return text
    .trimEnd()
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line))
}

describe('Winston migration guide examples', () => {
  const guide = readFileSync(GUIDE_PATH, 'utf8')
  const examples = extractExamples(guide)

  it('contains all expected runnable examples', () => {
    assert.deepEqual([...examples.keys()].sort(), [...EXPECTED_EXAMPLES].sort())
  })

  it('runs levels example', () => {
    const { stdout } = runExample(examples.get('levels'))
    const records = parseLines(stdout)
    assert.deepEqual(
      records.map((r) => [r.level, r.msg]),
      [
        ['warn', 'warning emitted'],
        ['debug', 'dynamic level'],
      ],
    )
  })

  it('runs json-timestamps example', () => {
    const { stdout } = runExample(examples.get('json-timestamps'))
    const records = parseLines(stdout)
    assert.equal(records.length, 3)
    assert.equal(records[0].service, 'api')
    assert.equal(records[0].port, 3000)
    assert.equal(typeof records[0].time, 'string')
    assert.equal(Number.isNaN(Date.parse(records[0].time)), false)
    assert.equal(typeof records[1].time, 'number')
    assert.equal('time' in records[2], false)
  })

  it('runs child-bindings example', () => {
    const { stdout } = runExample(examples.get('child-bindings'))
    const records = parseLines(stdout)
    assert.equal(records.length, 2)
    assert.equal(records[0].service, 'api')
    assert.equal(records[0].component, 'worker')
    assert.equal(records[0].queue, 'embeddings')
    assert.equal(records[0].jobId, '42')
    assert.equal(records[1].service, 'api')
    assert.equal(records[1].msg, 'parent still active')
    assert.equal('component' in records[1], false)
  })

  it('runs request-context example', () => {
    const { stdout } = runExample(examples.get('request-context'))
    const records = parseLines(stdout)
    assert.equal(records.length, 1)
    assert.equal(records[0].requestId, 'req-123')
    assert.equal(records[0].tenantId, 't-1')
    assert.equal(records[0].path, '/api/chat')
    assert.equal(records[0].msg, 'handled')
  })

  it('runs errors example', () => {
    const { stdout } = runExample(examples.get('errors'))
    const records = parseLines(stdout)
    assert.equal(records.length, 4)
    assert.equal(records[0].err.message, 'Upstream timeout')
    assert.equal(records[0].err.statusCode, 502)
    assert.equal(records[0].err.code, 'E_UPSTREAM')
    assert.equal(records[0].err.cause.message, 'ECONNRESET')
    assert.equal(records[0].provider, 'openai')
    assert.equal(records[1].msg, 'Upstream timeout')
    assert.equal(records[1].err.statusCode, 502)
    assert.equal(records[2].reason.message, 'nested failure')
    assert.equal(records[3].err.type, 'AggregateError')
    assert.equal(records[3].err.errors.length, 2)
    assert.equal(records[3].err.errors[0].message, 'first')
  })

  it('runs pretty-output example', () => {
    const { stdout } = runExample(examples.get('pretty-output'))
    assert.match(stdout, /INFO: \[req-abc\] request handled \{"status":200\}/)
    assert.doesNotMatch(stdout, /tenantId|"env"|"pid"/)
  })

  it('runs file-and-batch example', () => {
    const { stdout, errorLog, combinedLog } = runExample(
      examples.get('file-and-batch'),
    )
    assert.match(stdout, /DEBUG: console only/)
    assert.match(stdout, /INFO: combined and batched \{"route":"\/health"\}/)
    assert.match(stdout, /ERROR: all destinations \{"status":500\}/)
    assert.match(stdout, /\{"batchedCount":3\}/)

    const errorRecords = parseLines(errorLog)
    assert.equal(errorRecords.length, 1)
    assert.equal(errorRecords[0].level, 'error')
    assert.equal(errorRecords[0].status, 500)

    const combinedRecords = parseLines(combinedLog)
    assert.equal(combinedRecords.length, 2)
    assert.deepEqual(
      combinedRecords.map((r) => r.level),
      ['info', 'error'],
    )
  })
})
