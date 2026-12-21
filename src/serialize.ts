import {
  LEVEL_JSON_EPOCH_PREFIX,
  LEVEL_JSON_NO_TIME_PREFIX,
  LEVEL_JSON_PREFIX,
  type LogLevel,
} from './levels.js'
import { type CompiledRedactor, redactObject } from './redact.js'

/**
 * Controls how timestamps are emitted in JSON log entries.
 * - `'iso'` (default): UTC ISO-8601 string (cached per millisecond)
 * - `'epoch'`: Unix epoch timestamp in milliseconds
 * - `false`: omit the `"time"` field
 */
export type TimestampOption = 'iso' | 'epoch' | false

/**
 * Custom field serializer functions keyed by top-level property name.
 */
export type Serializers = Record<string, (value: unknown) => unknown>

let lastIsoMs = -1
let lastIsoString = ''

/**
 * Returns the current UTC ISO-8601 timestamp, cached for the current millisecond.
 * Under high throughput this avoids repeated `Date` allocations and formatting.
 *
 * @returns An ISO-8601 timestamp string.
 */
function getIsoTimestamp(): string {
  const now = Date.now()
  if (now !== lastIsoMs) {
    lastIsoMs = now
    lastIsoString = new Date(now).toISOString()
  }
  return lastIsoString
}

const UNREADABLE = '[Unserializable]'
const MAX_DEPTH = 64
const MAX_ENTRIES = 10_000
type Traversal = { ancestors: object[]; remaining: number; fallback: boolean }

function read(source: object, key: string): unknown {
  try {
    return (source as Fields)[key]
  } catch {
    return UNREADABLE
  }
}

// Normalize into owned containers. No callable toJSON can reach the renderer
// after redaction, and shared children are visited independently on each path.
function normalize(value: unknown, key: string, walk: Traversal): unknown {
  if (value == null || typeof value === 'string' || typeof value === 'boolean')
    return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint') {
    walk.fallback = true
    return String(value)
  }
  if (typeof value === 'symbol') return undefined
  try {
    const project = (value as { toJSON?: unknown }).toJSON
    if (typeof project === 'function') {
      // JSON invokes a projection once at this key, even if its result has
      // its own toJSON method. Never fall back to the unprojected object.
      value = project.call(value, key)
    }
    if (typeof value === 'function' || typeof value === 'symbol')
      return undefined
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'number' && !Number.isFinite(value)) return null
      return typeof value === 'bigint' ? String(value) : value
    }
    const plain = Object.getPrototypeOf(value) === Object.prototype
    if (!plain) {
      // Only intrinsic unboxing can guarantee that no caller-owned object escapes.
      if (value instanceof Number) return Number.prototype.valueOf.call(value)
      if (value instanceof String) return String.prototype.valueOf.call(value)
      if (value instanceof Boolean) return Boolean.prototype.valueOf.call(value)
    }
    const { ancestors } = walk
    const error = !plain && value instanceof Error
    if (ancestors.includes(value)) {
      walk.fallback = true
      return error ? { type: 'Error', message: '[Circular]' } : '[Circular]'
    }
    if (ancestors.length >= MAX_DEPTH) return '[MaxDepth]'
    ancestors.push(value)
    try {
      if (Array.isArray(value)) {
        const result: unknown[] = []
        const length = value.length
        for (let i = 0; i < length; i++) {
          if (--walk.remaining < 0 && walk.fallback) {
            result.push('[Truncated]')
            break
          }
          const index = String(i)
          result.push(normalize(read(value, index), index, walk) ?? null)
        }
        return result
      }
      const out: Fields = {}
      if (error) {
        walk.fallback = true
        const name = read(value, 'name')
        out.type = typeof name === 'string' && name ? name : 'Error'
        for (const prop of ['message', 'stack', 'cause']) {
          const item = normalize(read(value, prop), prop, walk)
          if (item !== undefined) out[prop] = item
        }
      }
      for (const prop in value) {
        if (!Object.hasOwn(value, prop)) continue
        if (
          error &&
          (prop === 'type' ||
            prop === 'message' ||
            prop === 'stack' ||
            prop === 'cause')
        )
          continue
        const limit = --walk.remaining < 0 && walk.fallback
        const item = limit
          ? '[Truncated]'
          : normalize(read(value, prop), prop, walk)
        if (item !== undefined) {
          if (prop === '__proto__')
            Object.defineProperty(out, prop, {
              value: item,
              enumerable: true,
              writable: true,
              configurable: true,
            })
          else out[prop] = item
        }
        if (limit) break
      }
      return out
    } finally {
      ancestors.pop()
    }
  } catch {
    return UNREADABLE
  }
}

function applySerializers(obj: Fields, serializers: Serializers): Fields {
  let clone: Fields | undefined
  for (const key in serializers) {
    if (!Object.hasOwn(serializers, key) || !Object.hasOwn(obj, key)) continue
    if (!clone) {
      clone = Object.create(null) as Fields
      for (const name of Object.keys(obj)) clone[name] = read(obj, name)
    }
    try {
      clone[key] = serializers[key](clone[key])
    } catch {
      // Falling back to the unmodified value could disclose sensitive data.
      clone[key] = UNREADABLE
    }
  }
  return clone ?? obj
}

// A single shallow copy captures getters and keeps primitive-only records
// off the recursive path. Allocate traversal state only for complex values.
function copyRecord(fields: Fields): Fields {
  const copy = { ...fields }
  let walk: Traversal | undefined
  for (const key in copy) {
    if (!Object.hasOwn(copy, key)) continue
    const value = copy[key]
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    )
      continue
    walk ??= { ancestors: [fields], remaining: MAX_ENTRIES, fallback: false }
    const item = normalize(value, key, walk)
    if (item === undefined) delete copy[key]
    else copy[key] = item
  }
  return copy
}

export function snapshot(
  obj: Fields | Error,
  options?: SerializeFieldsOptions,
): Fields {
  let fields = obj instanceof Error ? { err: obj } : obj
  if (options?.serializers)
    fields = applySerializers(fields, options.serializers)
  try {
    if (
      Object.getPrototypeOf(fields) === Object.prototype &&
      !('toJSON' in fields)
    ) {
      const copy = copyRecord(fields)
      if (options?.redactor) redactObject(copy, options.redactor)
      return copy
    }
  } catch {
    // A throwing accessor needs field-by-field isolation.
  }
  const data = normalize(fields, '', {
    ancestors: [],
    remaining: MAX_ENTRIES,
    fallback: false,
  })
  if (data === undefined) return {}
  const output: Fields =
    data !== null && typeof data === 'object' && !Array.isArray(data)
      ? (data as Fields)
      : { value: data }
  if (options?.redactor) redactObject(output, options.redactor)
  return output
}

/** Only derive a message from the final, possibly censored error. */
function errorMessage(fields: Record<string, unknown>): string | undefined {
  const err = fields.err
  return err &&
    typeof err === 'object' &&
    'message' in err &&
    typeof err.message === 'string'
    ? err.message
    : undefined
}

export function fieldsFragment(fields: Fields): string {
  const raw = JSON.stringify(fields)
  if (raw === '{}' || raw === undefined) return ''
  if (raw[0] !== '{') return `"value":${raw},`
  return `${raw.slice(1, -1)},`
}

/**
 * Options influencing field serialization.
 */
interface SerializeFieldsOptions {
  redactor?: CompiledRedactor
  serializers?: Serializers
}

/**
 * Parameters for formatting a single NDJSON log line.
 */
interface FormatJsonLineParams {
  level: LogLevel
  baseFragment: string
  timestamp?: TimestampOption
  mixinFields?: Record<string, unknown>
  fields?: Record<string, unknown> | Error
  msg?: string
  redactor?: CompiledRedactor
  serializers?: Serializers
}

function buildLinePrefix(level: LogLevel, timestamp: TimestampOption): string {
  if (timestamp === 'epoch') {
    return `${LEVEL_JSON_EPOCH_PREFIX[level]}${Date.now()},`
  }
  if (timestamp === false) {
    return LEVEL_JSON_NO_TIME_PREFIX[level]
  }
  return `${LEVEL_JSON_PREFIX[level]}${getIsoTimestamp()}",`
}

type Fields = Record<string, unknown>

export function prepareRecord(
  base: Fields | undefined,
  params: SerializeFieldsOptions & {
    mixinFields?: Fields
    fields?: Fields | Error
    msg?: string
  },
) {
  const context = params.mixinFields && snapshot(params.mixinFields, params)
  const input = params.fields && snapshot(params.fields, params)
  return mergeFields(
    base,
    context,
    input,
    params.msg ??
      (params.fields instanceof Error && input
        ? errorMessage(input)
        : undefined),
  )
}

function mergeFields(
  base: Fields | undefined,
  context: Fields | undefined,
  input: Fields | undefined,
  explicit: string | undefined,
) {
  const fields = { ...base, ...context, ...input }
  const msg =
    explicit ?? (typeof fields.msg === 'string' ? fields.msg : undefined)
  delete fields.level
  delete fields.time
  delete fields.msg
  return { fields, msg }
}

export function renderJson(
  level: LogLevel,
  timestamp: TimestampOption,
  fragment: string,
  msg?: string,
): string {
  const line = buildLinePrefix(level, timestamp) + fragment
  return msg === undefined
    ? `${line.slice(0, -1)}}\n`
    : `${line}"msg":${JSON.stringify(msg)}}\n`
}

// Only concatenate normalized fragments with disjoint keys. No getters,
// projections or callbacks run while inspecting these private snapshots.
function disjoint(
  input: Fields | undefined,
  keys: string[],
  context?: Fields,
): boolean {
  if (!input) return true
  if (
    Object.hasOwn(input, 'level') ||
    Object.hasOwn(input, 'time') ||
    Object.hasOwn(input, 'msg')
  )
    return false
  for (const key of keys) if (Object.hasOwn(input, key)) return false
  if (context) {
    for (const key in context)
      if (Object.hasOwn(context, key) && Object.hasOwn(input, key)) return false
  }
  return true
}

export function formatBoundJson(
  params: FormatJsonLineParams,
  base: Fields,
  keys: string[],
): string {
  const { fields, level, timestamp = 'iso', mixinFields } = params
  const context = mixinFields && snapshot(mixinFields, params)
  const input = fields && snapshot(fields, params)
  const msg =
    params.msg ??
    (fields instanceof Error && input ? errorMessage(input) : undefined)
  if (
    !Object.hasOwn(base, 'msg') &&
    disjoint(context, keys) &&
    disjoint(input, keys, context)
  ) {
    let fragment = params.baseFragment
    if (context) fragment += fieldsFragment(context)
    if (input) fragment += fieldsFragment(input)
    return renderJson(level, timestamp, fragment, msg)
  }
  const record = mergeFields(base, context, input, msg)
  return renderJson(level, timestamp, fieldsFragment(record.fields), record.msg)
}
