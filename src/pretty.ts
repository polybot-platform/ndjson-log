import type { LogLevel } from './levels.js'
import type { CompiledRedactor } from './redact.js'
import { prepareRecord, type Serializers, snapshot } from './serialize.js'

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

/**
 * Inputs passed to the pretty line formatter.
 */
export interface FormatPrettyLineParams {
  level: LogLevel
  base?: Record<string, unknown>
  mixinFields?: Record<string, unknown>
  fields?: Record<string, unknown> | Error
  msg?: string
  options?: PrettyOptions
  redactor?: CompiledRedactor
  serializers?: Serializers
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

/**
 * Formats a log entry into a human-readable, optionally ANSI-colorized line.
 * Runs in-process with zero worker threads or external dependencies on both
 * Bun and Node.js.
 *
 * @param params - Log entry values and pretty options.
 * @returns Formatted line ending with `\n`.
 */
export function formatPrettyLine(params: FormatPrettyLineParams): string {
  const base = params.base && snapshot(params.base, params)
  return renderPretty(params.level, prepareRecord(base, params), params.options)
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
  const { fields, msg: text } = record
  let inlineVal: string | undefined
  for (const [key, value] of Object.entries(fields)) {
    if (key === inlineKey) {
      if (value != null)
        inlineVal =
          typeof value === 'object' ? JSON.stringify(value) : String(value)
    } else if (!ignored.has(key)) {
      if (
        value &&
        typeof value === 'object' &&
        'stack' in value &&
        typeof value.stack === 'string' &&
        ('type' in value || key === 'err' || key === 'error')
      )
        stacks.push(value.stack)
      else extras[key] = value
    }
  }
  const inlinePart = inlineVal
    ? ` ${colorize ? `${ANSI_DIM}[${inlineVal}]${ANSI_RESET}` : `[${inlineVal}]`}`
    : ''

  const extrasText = Object.keys(extras).length ? JSON.stringify(extras) : ''
  const extrasPart = extrasText
    ? ` ${colorize ? `${ANSI_DIM}${extrasText}${ANSI_RESET}` : extrasText}`
    : ''

  let line = `${timePart} ${badge}:${inlinePart}${text ? ` ${text}` : ''}${extrasPart}\n`
  for (const stack of stacks) {
    line += `    ${stack.replaceAll('\n', '\n    ')}\n`
  }
  return line
}
