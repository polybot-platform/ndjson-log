import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { cpus, release, tmpdir, totalmem } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('.', import.meta.url)))
mkdirSync('results', { recursive: true })
const dir = mkdtempSync(join(tmpdir(), 'nd-throughput-'))
const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
const records = 10000,
  warmups = 2,
  runs = 5,
  processes = 5
const names = ['ndjson-log', 'pino']
const median = (values) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]
const invoke = (runtime, args) =>
  execFileSync(runtime, args, { encoding: 'utf8', timeout: 30000 })
function measure(runtime, name, mode, count, rounds) {
  const start = performance.now()
  invoke(runtime, [
    'fixture/throughput.mjs',
    name,
    mode,
    dir,
    String(count),
    String(rounds),
  ])
  const elapsedMs = performance.now() - start
  const samples = json(join(dir, 'samples.json'))
  assert.equal(samples.length, rounds)
  for (let i = 0; i < rounds; i++) {
    const file = join(dir, `${i}.log`)
    const lines = readFileSync(file, 'utf8').split('\n')
    assert.equal(lines.pop(), '')
    assert.equal(lines.length, count, `${runtime} ${name} ${mode} count`)
    for (const line of lines) {
      if (mode === 'pretty') {
        assert.match(line, /INFO.*Request completed.*POST.*demo/)
      } else {
        const record = JSON.parse(line)
        assert.equal(record.level, 'info')
        assert.equal(new Date(record.time).toISOString(), record.time)
        assert.equal(record.env, 'production')
        assert.ok(record.pid > 0)
        assert.equal(record.msg, 'Request completed')
        if (mode === 'child') assert.equal(record.component, 'api')
        if (mode === 'mixin') assert.equal(record.requestId, 'test-request')
        if (mode === 'error')
          assert.equal(record.err.message, 'synthetic failure')
        if (mode.startsWith('request'))
          assert.equal(record.pathname, '/api/chat')
      }
    }
    samples[i].received = lines.length
    rmSync(file)
  }
  return { samples, elapsedMs }
}

try {
  const target = join(dir, 'bundle.json')
  invoke('bun', ['fixture/bundle.mjs', target])
  const env = {
    platform: process.platform,
    arch: process.arch,
    release: release(),
    cpu: cpus()[0].model,
    logicalCpus: cpus().length,
    totalMemory: totalmem(),
    node: process.version,
    bun: invoke('bun', ['--version']).trim(),
    versions: {
      'ndjson-log': json('fixture/node_modules/ndjson-log/package.json')
        .version,
      ...json('package.json').dependencies,
    },
  }
  for (const runtime of ['node', 'bun']) {
    const results = {
      env,
      runtime,
      bundleBytes: json(target),
      records,
      warmups,
      runs,
      processes,
      startup: [],
      throughput: [],
    }
    for (const name of names) {
      const samples = []
      for (let i = 0; i < warmups + runs; i++) {
        const {
          elapsedMs,
          samples: [{ rss, heapUsed }],
        } = measure(runtime, name, 'request-sync', 1, 1)
        if (i >= warmups) samples.push({ elapsedMs, rss, heapUsed })
      }
      results.startup.push({
        name,
        medianMs: median(samples.map((s) => s.elapsedMs)),
        samples,
      })
    }
    for (const mode of [
      'string-sync',
      'request-sync',
      'string-buffered',
      'request-buffered',
      'child',
      'mixin',
      'error',
      'pretty',
    ]) {
      // One process can settle on slower machine code or a busier core. Alternate
      // loggers across several processes and pool their measured rounds.
      const pooled = { 'ndjson-log': [], pino: [] }
      for (let i = 0; i < processes; i++) {
        for (const name of names) {
          const { samples } = measure(
            runtime,
            name,
            mode,
            records,
            runs + warmups,
          )
          pooled[name].push(...samples.slice(warmups))
        }
      }
      for (const name of names) {
        const samples = pooled[name]
        const ops = Math.round(
          (records * 1000) / median(samples.map((s) => s.totalMs)),
        )
        console.log(runtime, mode, name, ops)
        results.throughput.push({ mode, name, ops, samples })
      }
    }
    writeFileSync(
      `results/${runtime}.json`,
      `${JSON.stringify(results, null, 2)}\n`,
    )
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
