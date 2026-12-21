import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createLogger, createPrettyDestination } from '../dist/index.js'

function capture(options = {}) {
  const lines = []
  const writer = {
    write: (line) => lines.push(line),
    flush() {},
    close() {},
  }
  const log = createLogger({
    destinations: [
      createPrettyDestination({ writer, colorize: false, ...options }),
    ],
  })
  return { log, lines }
}

const controls = Array.from({ length: 0xa0 }, (_, code) =>
  String.fromCharCode(code),
).filter((char) => /\p{Cc}/u.test(char) && char !== '\t')

it('escapes every control character except tabs outside stack traces', () => {
  assert.equal(controls.length, 64)
  const { log, lines } = capture({ inlineField: 'user' })
  for (const char of controls) {
    const text = `a${char}b`
    log.info({ user: text, [text]: text, nested: { [text]: text } }, text)
    log.info({ user: { [text]: text } }, 'object inline')
    for (const line of lines.splice(0)) {
      assert.equal(line.at(-1), '\n')
      assert.doesNotMatch(line.slice(0, -1), /\p{Cc}/u)
    }
  }
})

it('shows a forged line and color codes as text', () => {
  const { log, lines } = capture({ inlineField: 'user' })
  log.info(
    { user: 'eve\r[00:00:00.000] FATAL:' },
    'hi\n[00:00:00.000] ERROR: fake \x1b[31mred\x9b0m',
  )
  assert.match(
    lines[0],
    /INFO: \[eve\\r\[00:00:00\.000\] FATAL:\] hi\\n\[00:00:00\.000\] ERROR: fake \\u001b\[31mred\\u009b0m\n$/,
  )
})

it('keeps ordinary text, tabs and Unicode unchanged', () => {
  const { log, lines } = capture()
  const text = 'tab\there "quoted" C:\\new é 日本 😀 \u2028'
  log.info(text)
  assert.ok(lines[0].endsWith(`INFO: ${text}\n`))
})

it('keeps stack traces readable but indents every line', () => {
  const { log, lines } = capture()
  const error = new Error('first\n[00:00:00.000] ERROR: fake\r\x1b[2Jend')
  log.error(error)
  const [head, ...stack] = lines[0].trimEnd().split('\n')
  assert.match(head, /ERROR: first\\n\[00:00:00\.000\] ERROR: fake\\r\\u001b/)
  assert.ok(stack.length > 2)
  for (const line of stack) assert.match(line, /^ {4}/)
  assert.doesNotMatch(lines[0].replaceAll('\n', ''), /\p{Cc}/u)
  assert.match(lines[0], /\n {4}\[00:00:00\.000\] ERROR: fake\\r\\u001b\[2Jend/)
})

it('still emits its own colors', () => {
  const { log, lines } = capture({ colorize: true })
  log.info({ a: 1 }, 'text \x1b[31m')
  assert.ok(lines[0].includes('\x1b[32mINFO\x1b[0m: text \\u001b[31m'))
})
