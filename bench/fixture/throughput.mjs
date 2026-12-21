import { AsyncLocalStorage } from 'node:async_hooks'
import { once } from 'node:events'
import { fsync, openSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [name, mode, dir, iterations, rounds] = process.argv.slice(2)
const count = Number(iterations)
const base = { env: 'production', pid: process.pid }
const fields = {
  method: 'POST',
  pathname: '/api/chat',
  status: 200,
  durationMs: 42,
  tenantId: 'demo',
}
const context = new AsyncLocalStorage()
context.enterWith({ requestId: 'test-request' })
const mixin = mode === 'mixin' ? () => ({ ...context.getStore() }) : undefined
const failure =
  mode === 'error' ? { err: new Error('synthetic failure') } : undefined
const buffered = mode.endsWith('buffered')
const pretty = mode === 'pretty'
const library = await import(name)
const format =
  pretty && name === 'pino'
    ? (await import('pino-pretty')).default.prettyFactory({
        colorize: false,
        singleLine: true,
        ignore: 'pid,env',
      })
    : null
function make(path) {
  const fd = openSync(path, 'w')
  if (name === 'pino') {
    const pino = library.default
    const sink = pino.destination({
      dest: fd,
      sync: !buffered,
      minLength: buffered ? 4096 : 0,
    })
    const output = format ? { write: (line) => sink.write(format(line)) } : sink
    const log = pino(
      {
        base,
        mixin,
        timestamp: pino.stdTimeFunctions.isoTime,
        formatters: { level: (label) => ({ level: label }) },
      },
      output,
    )
    return {
      log,
      async drain() {
        const closed = once(sink, 'close')
        sink.end()
        await closed
      },
    }
  }
  const writer = library.createFdWriter({
    fd,
    closeOnExit: true,
    sync: !buffered,
    minLength: 4096,
  })
  const dest = pretty
    ? library.createPrettyDestination({
        writer,
        colorize: false,
        ignore: ['pid', 'env'],
      })
    : { kind: 'json', writer }
  const log = library.createLogger({ base, mixin, destinations: [dest] })
  return {
    log,
    async drain() {
      await log.flushAsync()
      await new Promise((resolve, reject) =>
        fsync(fd, (err) => (err ? reject(err) : resolve())),
      )
      log.close()
    },
  }
}

const samples = []
for (let round = 0; round < Number(rounds); round++) {
  const path = join(dir, `${round}.log`)
  const { log: root, drain } = make(path)
  if (process.argv.includes('--memory')) {
    const { measureMemory } = await import('./memory.mjs')
    samples.push(...(await measureMemory(root, fields, drain, count)))
    break
  }
  const log = mode === 'child' ? root.child({ component: 'api' }) : root
  const start = performance.now()
  if (mode.startsWith('string')) {
    for (let i = 0; i < count; i++) log.info('Request completed')
  } else if (failure) {
    for (let i = 0; i < count; i++) log.info(failure, 'Request completed')
  } else {
    for (let i = 0; i < count; i++) log.info(fields, 'Request completed')
  }
  const emitted = performance.now()
  await drain()
  const end = performance.now()
  const { rss, heapUsed } = process.memoryUsage()
  samples.push({
    emitMs: emitted - start,
    drainMs: end - emitted,
    totalMs: end - start,
    rss,
    heapUsed,
  })
}
writeFileSync(join(dir, 'samples.json'), JSON.stringify(samples))
