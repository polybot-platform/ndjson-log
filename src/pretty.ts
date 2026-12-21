import type { LogLevel } from './levels.js'
import type { prepareRecord } from './serialize.js'

/**
 * Configuration options for the in-process ANSI pretty formatter.
 */
export interface PrettyOptions {
  /** Emit ANSI color escape sequences. Auto-detected from runtime/TTY when omitted. */
  colorize?: boolean
  /** Field names omitted from trailing structured metadata output. */
  ignore?: readonly string[]
  /** Field name rendered inline in brackets before the message (e.g. `'requestId'`). */
  inlineField?: string
}

const ANSI_RESET = '\x1b[0m'
const ANSI_DIM = '\x1b[2m'
const ANSI_GRAY = '\x1b[90m'

const LEVEL_LABELS: Record<LogLevel, string> = {
  trace: 'TRACE',
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARN',
  error: 'ERROR',
  fatal: 'FATAL',
}

const LEVEL_COLORS: Record<LogLevel, string> = {
  trace: '\x1b[90m',
  debug: '\x1b[34m',
  info: '\x1b[32m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
  fatal: '\x1b[1;31m',
}

let lastLocalMs = -1
let lastLocalTime = ''

function detectAnsiColors(): boolean {
  const bunGlobal = (globalThis as { Bun?: { enableANSIColors?: boolean } }).Bun
  if (bunGlobal && typeof bunGlobal.enableANSIColors === 'boolean') {
    return bunGlobal.enableANSIColors
  }
  return Boolean(typeof process !== 'undefined' && process.stdout?.isTTY)
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0')
}

function getLocalTime(): string {
  const now = Date.now()
  if (now !== lastLocalMs) {
    lastLocalMs = now
    const d = new Date(now)
    lastLocalTime = `${pad(d.getHours(), 2)}:${pad(d.getMinutes(), 2)}:${pad(d.getSeconds(), 2)}.${pad(d.getMilliseconds(), 3)}`
  }
  return lastLocalTime
}

// Untrusted text must not start a new line, move the cursor or change colors.
// Tabs are harmless. Stack traces also keep line breaks, which are indented.
const UNSAFE_IN_LINE = /[^\t\P{Cc}]/u
const UNSAFE_IN_STACK = /[^\t\n\P{Cc}]/u

function escapeControls(text: string, unsafe: RegExp): string {
  // Almost no text needs escaping, and a test is much cheaper than a replace.
  if (!unsafe.test(text)) return text
  return text.replace(/\p{Cc}/gu, (char) => {
    if (!unsafe.test(char)) return char
    if (char === '\n') return '\\n'
    if (char === '\r') return '\\r'
    return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  })
}

export function renderPretty(
  level: LogLevel,
  record: ReturnType<typeof prepareRecord>,
  options?: PrettyOptions,
): string {
  const colorize = options?.colorize ?? detectAnsiColors()
  const ignored = new Set(options?.ignore)
  const inlineKey = options?.inlineField
  const time = getLocalTime()
  const label = LEVEL_LABELS[level]
  const badge = colorize ? `${LEVEL_COLORS[level]}${label}${ANSI_RESET}` : label
  const timePart = colorize ? `${ANSI_GRAY}[${time}]${ANSI_RESET}` : `[${time}]`
  const extras: Record<string, unknown> = Object.create(null)
  const stacks: string[] = []
  const { fields, msg } = record
  const text = msg && escapeControls(msg, UNSAFE_IN_LINE)
  let inlineVal: string | undefined
  for (const [key, value] of Object.entries(fields)) {
    if (key === inlineKey) {
      if (value != null)
        inlineVal = escapeControls(
          typeof value === 'object' ? JSON.stringify(value) : String(value),
          UNSAFE_IN_LINE,
        )
    } else if (!ignored.has(key)) {
      if (
        value &&
        typeof value === 'object' &&
        'stack' in value &&
        typeof value.stack === 'string' &&
        ('type' in value || key === 'err' || key === 'error')
      ) {
        const { stack, ...metadata } = value
        stacks.push(stack)
        if (Object.keys(metadata).length) extras[key] = metadata
      } else extras[key] = value
    }
  }
  const inlinePart = inlineVal
    ? ` ${colorize ? `${ANSI_DIM}[${inlineVal}]${ANSI_RESET}` : `[${inlineVal}]`}`
    : ''

  // JSON leaves DEL and the C1 range as they are, including a one-byte CSI.
  const extrasText = Object.keys(extras).length
    ? escapeControls(JSON.stringify(extras), UNSAFE_IN_LINE)
    : ''
  const extrasPart = extrasText
    ? ` ${colorize ? `${ANSI_DIM}${extrasText}${ANSI_RESET}` : extrasText}`
    : ''

  let line = `${timePart} ${badge}:${inlinePart}${text ? ` ${text}` : ''}${extrasPart}\n`
  for (const stack of stacks) {
    const safe = escapeControls(stack, UNSAFE_IN_STACK)
    line += `    ${safe.replaceAll('\n', '\n    ')}\n`
  }
  return line
}
