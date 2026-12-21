import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { it } from 'node:test'
import {
  createBatchDestination,
  createLogger,
  createPrettyDestination,
} from '../dist/index.js'

it('honors per-destination formatting and filtering in either order', () => {
  for (const reverse of [false, true]) {
    const a = [],
      b = []
    const writer = (out) => ({
      write: (s) => out.push(s),
      flush() {},
      close() {},
    })
    const targets = [
      createPrettyDestination({
        colorize: false,
        ignore: ['name'],
        inlineField: 'token',
        writer: writer(a),
      }),
      createPrettyDestination({
        colorize: true,
        minLevel: 'warn',
        ignore: ['region'],
        inlineField: 'name',
        writer: writer(b),
      }),
    ]
    const log = createLogger({
      destinations: reverse ? targets.reverse() : targets,
      redact: ['token'],
    })
    const fields = { name: 'alpha', region: 'west', token: 'secret' }
    log.info(fields, 'one')
    log.warn(fields, 'two')
    assert.equal(a.length, 2)
    assert.equal(b.length, 1)
    assert.match(a[1], /WARN: \[\[REDACTED\]\] two {"region":"west"}/)
    assert.doesNotMatch(a.join(''), /alpha|secret/)
    assert.ok(!a.join('').includes('\x1b'))
    assert.ok(b[0].includes('\x1b'))
    assert.match(b[0], /\[alpha\]/)
    assert.match(b[0], /REDACTED/)
    assert.doesNotMatch(b[0], /secret|west|one/)
    log.close()
  }
})

for (const mode of ['natural', 'explicit', 'SIGTERM']) {
  if (mode === 'SIGTERM' && process.platform === 'win32') continue
  it(`drains buffered output on ${mode} shutdown`, () => {
    const script = `
 import {createLogger,createBatchDestination,createStdoutDestination} from '${new URL('../dist/index.js', import.meta.url).href}'
 const mode='${mode}'
 let received
 const destinations=[createStdoutDestination({sync:false,flushIntervalMs:60000})]
 if(mode!=='natural')destinations.push(createBatchDestination({send:async lines=>{
 await new Promise(resolve=>setTimeout(resolve,10))
 received=JSON.parse(lines[0]).msg
 }}))
 const log=createLogger({destinations})
 log.info(mode)
 async function stop(){
 await log.flushAsync({timeoutMs:2000})
 if(received!==mode)process.exitCode=3
 log.close()
 log.info('ignored')
 }
 if(mode==='explicit')await stop()
 if(mode==='SIGTERM'){
 const guard=setTimeout(()=>process.exit(2),4000)
 process.once(mode,async()=>{await stop();clearTimeout(guard)})
 process.kill(process.pid,mode)
 }
 `
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', script],
      { timeout: 8000, encoding: 'utf8' },
    )
    assert.equal(result.status, 0, String(result.error ?? result.stderr))
    assert.equal(JSON.parse(result.stdout).msg, mode)
  })
}

it('times out a stalled sender without cancelling a shared drain', async () => {
  let release
  const stalled = new Promise((resolve) => {
    release = resolve
  })
  const sent = []
  const log = createLogger({
    destinations: [
      createBatchDestination({
        send: async (lines) => {
          sent.push(...lines.map((s) => JSON.parse(s).msg))
          await stalled
        },
      }),
    ],
  })
  await assert.rejects(log.flushAsync({ timeoutMs: 0 }), /timeoutMs/)
  log.info('first')
  log.flush()
  const drain = log.flushAsync()
  log.info('during')
  await assert.rejects(log.flushAsync({ timeoutMs: 15 }), /timed out/)
  assert.deepEqual(sent, ['first'])
  release()
  await drain
  log.close()
  assert.deepEqual(sent, ['first', 'during'])
})
