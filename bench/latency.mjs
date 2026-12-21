import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('.', import.meta.url)))
mkdirSync('results', { recursive: true })
const dir = mkdtempSync(join(tmpdir(), 'nd-load-'))
const report = join(dir, 'report.json')
async function run(runtime, mode) {
  const child = spawn(runtime, ['fixture/load.mjs', mode, report], {
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 20000,
    killSignal: 'SIGKILL',
  })
  const done = once(child, 'close')
  const chunks = []
  for await (const chunk of child.stdout) {
    chunks.push(chunk)
    await delay(8)
  }
  const [code, signal] = await done
  assert.equal(code, 0, `${runtime} ${mode} exited with ${code ?? signal}`)
  const result = JSON.parse(readFileSync(report, 'utf8'))
  if (mode === 'stdout') {
    const lines = Buffer.concat(chunks).toString().split('\n')
    assert.equal(lines.pop(), '')
    let last = -1
    for (const line of lines) {
      const { id } = JSON.parse(line)
      assert.ok(id > last && id < result.emitted)
      last = id
    }
    result.received = lines.length
    result.drops = result.emitted - lines.length
    if (result.drops)
      assert.ok(result.droppedBytes > 0, 'unreported stdout loss')
  } else assert.equal(chunks.length, 0)
  assert.equal(result.received + result.drops, result.emitted)
  assert.equal(result.requestFailures, 0)
  assert.equal(result.attempted, result.requests * result.linesPerRequest)
  return result
}
try {
  const samples = []
  for (const runtime of ['node', 'bun']) {
    for (const mode of ['disabled', 'stdout', 'batch']) {
      for (let i = 0; i < 3; i++) {
        const sample = await run(runtime, mode)
        console.log(
          runtime,
          mode,
          sample.requestMs.p99,
          sample.received,
          sample.drops,
        )
        samples.push({ runtime, ...sample })
      }
    }
  }
  writeFileSync(
    'results/latency.json',
    `${JSON.stringify({ platform: process.platform, cpu: cpus()[0].model, samples }, null, 2)}\n`,
  )
} finally {
  rmSync(dir, { recursive: true, force: true })
}
