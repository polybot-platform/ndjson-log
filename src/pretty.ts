import type { LogLevel } from './levels.js'
import { type CompiledRedactor, redactObject } from './redact.js'
import {
  type Serializers,
  serializeError,
  serializeValueSafe,
} from './serialize.js'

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

function resolveInlineValue(
  key: string | undefined,
  params: FormatPrettyLineParams,
): string | undefined {
  if (!key) return undefined
  const fieldsObj =
    params.fields && !(params.fields instanceof Error)
      ? params.fields
      : undefined
  const raw =
    fieldsObj?.[key] ?? params.mixinFields?.[key] ?? params.base?.[key]
  return raw === undefined || raw === null ? undefined : String(raw)
}

function prepareSource(
  source: Record<string, unknown> | undefined,
  params: FormatPrettyLineParams,
): Record<string, unknown> | undefined {
  if (!source) return undefined
  let current = source
  if (params.serializers) {
    let clone: Record<string, unknown> | undefined
    for (const key of Object.keys(params.serializers)) {
      if (!Object.hasOwn(current, key)) continue
      clone ??= { ...current }
      clone[key] = params.serializers[key](current[key])
    }
    current = clone ?? current
  }
  if (params.redactor) {
    current = redactObject(current, params.redactor)
  }
  return current
}

function appendPrettySource(args: {
  source?: Record<string, unknown>
  ignored: ReadonlySet<string>
  extras: Record<string, unknown>
  stacks: string[]
}): void {
  const { source, ignored, extras, stacks } = args
  if (!source) return
  for (const key of Object.keys(source)) {
    if (ignored.has(key)) continue
    const val = source[key]
    if (val instanceof Error) {
      const serialized = serializeError(val)
      if (typeof serialized.stack === 'string') {
        stacks.push(serialized.stack)
      } else {
        extras[key] = serialized
      }
      continue
    }
    if (val !== undefined) {
      extras[key] = val
    }
  }
}

function collectPrettyMetadata(
  params: FormatPrettyLineParams,
  ignored: ReadonlySet<string>,
): { extras: Record<string, unknown>; stacks: string[] } {
  const extras: Record<string, unknown> = {}
  const stacks: string[] = []

  appendPrettySource({ source: params.base, ignored, extras, stacks })
  appendPrettySource({
    source: prepareSource(params.mixinFields, params),
    ignored,
    extras,
    stacks,
  })
  if (params.fields instanceof Error) {
    const serialized = serializeError(params.fields)
    if (typeof serialized.stack === 'string') {
      stacks.push(serialized.stack)
    }
  } else {
    appendPrettySource({
      source: prepareSource(params.fields, params),
      ignored,
      extras,
      stacks,
    })
  }

  return { extras, stacks }
}

function formatExtras(extras: Record<string, unknown>): string {
  if (Object.keys(extras).length === 0) return ''
  try {
    return JSON.stringify(extras)
  } catch {
    return JSON.stringify(serializeValueSafe(extras, new WeakSet()))
  }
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
  const colorize = params.options?.colorize ?? detectAnsiColors()
  const ignored = new Set<string>(params.options?.ignore ?? [])
  const inlineKey = params.options?.inlineField
  if (inlineKey) {
    ignored.add(inlineKey)
  }

  const time = getLocalTime()
  const label = LEVEL_LABELS[params.level]
  const badge = colorize
    ? `${LEVEL_COLORS[params.level]}${label}${ANSI_RESET}`
    : label
  const timePart = colorize ? `${ANSI_GRAY}[${time}]${ANSI_RESET}` : `[${time}]`

  const inlineVal = resolveInlineValue(inlineKey, params)
  const inlinePart = inlineVal
    ? ` ${colorize ? `${ANSI_DIM}[${inlineVal}]${ANSI_RESET}` : `[${inlineVal}]`}`
    : ''

  const text =
    params.msg ?? (params.fields instanceof Error ? params.fields.message : '')
  const { extras, stacks } = collectPrettyMetadata(params, ignored)
  const extrasText = formatExtras(extras)
  const extrasPart = extrasText
    ? ` ${colorize ? `${ANSI_DIM}${extrasText}${ANSI_RESET}` : extrasText}`
    : ''

  let line = `${timePart} ${badge}:${inlinePart}${text ? ` ${text}` : ''}${extrasPart}\n`
  for (const stack of stacks) {
    line += `    ${stack.replaceAll('\n', '\n    ')}\n`
  }
  return line
}
