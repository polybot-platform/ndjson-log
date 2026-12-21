// Bun-only experiment. FileSink is an incremental writer with different
// failure and flush semantics from the library's descriptor writer.
import assert from 'node:assert/strict'
import {
  closeSync,
  fsyncSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFdWriter, createLogger } from 'ndjson-log'

if (!process.versions.bun) throw new Error('Run this benchmark with Bun')
const dir = mkdtempSync(join(tmpdir(), 'ndjson-file-'))
const path = join(dir, 'log')
const count = 20000
const fields = { method: 'POST', path: '/chat', status: 200, tenant: 'demo' }
const message = 'Request completed'
const line = `${JSON.stringify({ level: 'info', ...fields, msg: message })}\n`
const prefix = 'existing\n'
const expected = prefix + line.repeat(count)

async function sample(native, threshold, formatted) {
  writeFileSync(path, prefix)
  const fd = openSync(path, 'a')
  try {
    const writer = native
      ? Bun.file(fd).writer({ highWaterMark: threshold })
      : createFdWriter({ fd, sync: false, minLength: threshold })
    const logger =
      formatted &&
      createLogger({
        timestamp: false,
        destinations: [{ kind: 'json', writer }],
      })
    const start = performance.now()
    if (logger) for (let i = 0; i < count; i++) logger.info(fields, message)
    else for (let i = 0; i < count; i++) writer.write(line)
    if (native) await writer.end()
    else {
      await writer.flushAsync()
      writer.close()
    }
    fsyncSync(fd)
    const elapsed = performance.now() - start
    assert.equal(
      readFileSync(path, 'utf8') === expected,
      true,
      'unexpected file contents',
    )
    return elapsed
  } finally {
    closeSync(fd)
  }
}
try {
  for (const formatted of [false, true]) {
    for (const threshold of [4096, 65536]) {
      const times = { fd: [], native: [] }
      for (let round = 0; round < 9; round++) {
        for (const native of [!!(round % 2), !(round % 2)]) {
          const ms = await sample(native, threshold, formatted)
          if (round >= 2) times[native ? 'native' : 'fd'].push(ms)
        }
      }
      const median = (values) => values.toSorted((a, b) => a - b)[3]
      console.log(
        JSON.stringify({
          formatted,
          threshold,
          count,
          fdMs: median(times.fd),
          nativeMs: median(times.native),
          times,
        }),
      )
    }
  }
} finally {
  rmSync(dir, { force: true, recursive: true })
}
