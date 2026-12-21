import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createLogger } from '../dist/index.js'

it('only the root closes shared writers, once each', async () => {
  const calls = []
  const writer = {
    write(line) {
      calls.push(JSON.parse(line).msg)
    },
    flush() {
      calls.push('flush')
    },
    async flushAsync() {
      calls.push('drain')
    },
    close() {
      calls.push('close')
    },
  }
  const root = createLogger({
    destinations: [
      { kind: 'json', writer },
      { kind: 'json', writer, minLevel: 'silent' },
    ],
  })
  const child = root.child({ a: 1 })
  const sibling = root.child({ b: 2 })
  const nested = child.child({ c: 3 })
  child.flush()
  await nested.flushAsync()
  child.close()
  child.close()
  child.info('closed')
  child.level = 'debug'
  child.debug('still closed')
  assert.equal(child.isLevelEnabled('info'), false)
  child.child({}).info('also closed')
  nested.info('nested')
  nested.close()
  root.info('root')
  sibling.info('sibling')
  root.close()
  root.close()
  sibling.info('after root close')
  sibling.close()
  assert.deepEqual(calls, [
    'flush',
    'drain',
    'nested',
    'root',
    'sibling',
    'close',
  ])
})

it('root closure silences existing methods on the single destination path', () => {
  let count = 0
  const writer = {
    write() {
      count++
    },
    flush() {},
    close() {
      count++
    },
  }
  const root = createLogger({ destinations: [{ kind: 'json', writer }] })
  const log = root.child({})
  const info = log.info
  root.close()
  info('ignored')
  assert.equal(log.isLevelEnabled('info'), false)
  assert.equal(count, 1)
})
