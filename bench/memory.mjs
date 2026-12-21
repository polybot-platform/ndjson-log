import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('.', import.meta.url)))
mkdirSync('results', { recursive: true })
const records = 50000
const trials = []
const version = (path) => JSON.parse(readFileSync(path, 'utf8')).version
const env = {
  platform: process.platform,
  arch: process.arch,
  cpu: cpus()[0].model,
  node: execFileSync('node', ['--version'], { encoding: 'utf8' }).trim(),
  bun: execFileSync('bun', ['--version'], { encoding: 'utf8' }).trim(),
  'ndjson-log': version('fixture/node_modules/ndjson-log/package.json'),
  pino: version('node_modules/pino/package.json'),
}
const dir = mkdtempSync(join(tmpdir(), 'nd-memory-'))
try {
  for (const runtime of ['node', 'bun']) {
    for (const mode of ['request-sync', 'request-buffered']) {
      for (let round = 0; round < 5; round++) {
        for (const name of ['ndjson-log', 'pino']) {
          const flags = runtime === 'node' ? ['--expose-gc'] : []
          execFileSync(
            runtime,
            [
              ...flags,
              'fixture/throughput.mjs',
              name,
              mode,
              dir,
              String(records),
              '1',
              '--memory',
            ],
            { timeout: 30000 },
          )
          const samples = JSON.parse(
            readFileSync(join(dir, 'samples.json'), 'utf8'),
          )
          assert.equal(samples.length, 13)
          for (const sample of samples) {
            assert.ok(sample.rss > 0 && sample.heapUsed > 0)
            for (const value of Object.values(sample.engine))
              assert.ok(Number.isFinite(value) && value >= 0)
          }
          const lines = readFileSync(join(dir, '0.log'), 'utf8').split('\n')
          assert.equal(lines.pop(), '')
          assert.equal(lines.length, records)
          for (const line of lines) {
            const record = JSON.parse(line)
            assert.equal(record.pathname, '/api/chat')
            assert.equal(record.msg, 'Request completed')
          }
          trials.push({ runtime, mode, name, round, samples })
        }
      }
      console.log(runtime, mode, 'validated')
    }
  }
  writeFileSync(
    'results/memory.json',
    `${JSON.stringify({ env, records, trials }, null, 2)}\n`,
  )
} finally {
  rmSync(dir, { recursive: true, force: true })
}
