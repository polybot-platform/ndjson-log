import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createLogger, createPrettyDestination } from '../dist/index.js'

const seed = Number(process.env.NDJSON_TEST_SEED ?? 0xdecafbad)
it(`preserves generated graphs and redacts wildcard paths (NDJSON_TEST_SEED=${seed})`, () => {
  assert.ok(Number.isSafeInteger(seed))
  let state = seed >>> 0
  function pick(items) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return items[Math.floor((state / 2 ** 32) * items.length)]
  }
  const keys = [
    '__proto__',
    'constructor',
    '',
    'a.b',
    '"\\',
    'line\nkey',
    '🦋',
    '星',
    '\ud800',
    '*',
    '0',
  ]
  const json = [],
    pretty = []
  const writer = (lines) => ({
    write: (line) => lines.push(line),
    flush() {},
    close() {},
  })
  for (let i = 0; i < 128; i++) {
    const secret = `hidden-${seed}-${i}`
    const leaf = Object.freeze({
      token: secret,
      data: pick([null, true, 'é\r\n😀', 123, 1n]),
    })
    let tree = leaf
    let path = 'token'
    for (let n = pick([1, 2, 3, 4, 5]); n > 0; n--) {
      tree = Object.freeze(
        pick([[tree, tree], { [pick(keys)]: tree, shared: tree }]),
      )
      path = `*.${path}`
    }
    const input = { tree, level: 'bogus', label: pick(keys) }
    if (pick([true, false])) input.self = input
    Object.freeze(input)
    const log = createLogger({
      redact: [`tree.${path}`],
      destinations: [
        { kind: 'json', writer: writer(json) },
        createPrettyDestination({ writer: writer(pretty), colorize: false }),
      ],
    })
    log.info(input, 'hello\nworld')
    log.close()
    assert.equal(json.length, i + 1)
    assert.equal(pretty.length, i + 1)
    assert.equal(json[i].split('\n').length, 2)
    const parsed = JSON.parse(json[i])
    assert.equal(parsed.level, 'info')
    assert.equal(parsed.label, input.label)
    if (input.self) assert.equal(parsed.self, '[Circular]')
    for (const line of [json[i], pretty[i]]) {
      assert.ok(!line.includes(secret), `case ${i}`)
      assert.ok(line.includes('[REDACTED]'))
    }
    assert.equal(leaf.token, secret)
    assert.equal(input.tree, tree)
  }
})
